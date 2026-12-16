import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { syncBuiltinESMExports } from "node:module";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { mock } from "node:test";
import writeFileAtomic from "write-file-atomic";
import { registeredSession } from "../support/native-readiness.ts";
import { killIfPresent } from "../support/cleanup.ts";
import { loadNativeAI } from "../support/native-host.ts";
import { loadSDK, runtimeEntry } from "../../src/agent/host.ts";
import {
  arr,
  bool,
  compile,
  int,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  unknown,
} from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import { hasErrorCode, isRecord, isUnknownArray, recordAt } from "../../src/shared/unknown.ts";
/** @import * as Storage from "../../src/agent/storage.ts" */

const [root = "", repo = "", sdkRoot = "", phase = ""] = process.argv.slice(2);
const cwd = path.join(root, "project"),
  agentDir = path.join(root, "agent");
const sdkLink = path.join(root, "selected-sdk");
if (phase === "park-sdk-outcome") {
  fs.mkdirSync(path.join(root, "node_modules"));
  fs.symlinkSync(path.dirname(sdkRoot), path.join(root, "node_modules/@earendil-works"), "dir");
  fs.symlinkSync(sdkRoot, sdkLink, "dir");
}
for (const key of Object.keys(process.env)) {
  // The codemode worker inherits the test runner's --import hook even after NODE_OPTIONS is cleared.
  if (key !== "PI_FORK_DIR" && (key.startsWith("PI_") || key === "NODE_OPTIONS")) {
    delete process.env[key];
  }
}
Object.assign(process.env, {
  HOME: root,
  PI_CODING_AGENT_DIR: agentDir,
  PI_PACKAGE_DIR: phase === "park-sdk-outcome" ? sdkLink : sdkRoot,
  SINGLE_AGENT_TEST_ROOT: root,
  PI_OFFLINE: "1",
  PI_INTERCOM_RUNTIME_DIR: path.join(root, "ic"),
});
for (const directory of [cwd, agentDir, path.join(cwd, ".pi/agents")]) {
  fs.mkdirSync(directory, { recursive: true });
}
fs.writeFileSync(path.join(cwd, "AGENTS.md"), "NATIVE_PROJECT_INSTRUCTION_4289\n");
fs.writeFileSync(
  path.join(cwd, ".pi/agents/default.md"),
  "---\nname: default\n---\nOBSOLETE_PROFILE_BODY\n",
);
/**
 * The child's settings files per phase, and whether its first request declares the probe tool
 * on a host with the `toolExposure` setting. `subagents.toolExposure` holds entries for
 * children only; they go on top of the child's own `toolExposure`.
 * @type {Record<string, { user: object, project: object, declared: boolean }>}
 */
const exposureCases = {
  "tool-exposure-unset": { user: {}, project: {}, declared: true },
  "tool-exposure-deferred": {
    user: { subagents: { toolExposure: { exposure_probe: "deferred" } } },
    project: {},
    declared: false,
  },
  "tool-exposure-precedence": {
    user: {
      toolExposure: { exposure_probe: "deferred" },
      subagents: { toolExposure: { exposure_probe: "direct" } },
    },
    project: {},
    declared: true,
  },
  // Both patterns match only the probe; the project file's pattern matches first.
  "tool-exposure-project": {
    user: { subagents: { toolExposure: { "exposure_*": "direct" } } },
    project: { subagents: { toolExposure: { "exposure_p*": "deferred" } } },
    declared: false,
  },
  "park-exposure": {
    user: { subagents: { toolExposure: { exposure_probe: "deferred" } } },
    project: {},
    declared: false,
  },
};
const exposure = exposureCases[phase];
const gate = phase === "early-guidance" || phase.startsWith("startup-death");
const gateFile = path.join(root, "startup-gate.mjs");
if (gate) {
  fs.writeFileSync(
    gateFile,
    `
    import fs from "node:fs";
    import { setTimeout as delay } from "node:timers/promises";
    import writeFileAtomic from ${JSON.stringify(import.meta.resolve("write-file-atomic"))};
    export default pi => pi.on(${JSON.stringify(phase === "early-guidance" ? "input" : "session_start")}, async () => {
      writeFileAtomic.sync(${JSON.stringify(path.join(root, "entered"))}, String(process.pid));
      while (!fs.existsSync(${JSON.stringify(path.join(root, "release-gate"))})) await delay(20);
    });`,
  );
}
fs.writeFileSync(
  path.join(agentDir, "settings.json"),
  JSON.stringify({
    extensions: [
      path.join(repo, "test/fixtures/single-agent-provider.mjs"),
      ...(gate ? [gateFile] : []),
    ],
    defaultProjectTrust: "always",
    retry: { enabled: false },
    compaction: { enabled: false },
    // The host registers codemode inactive; this is how a user's children get it.
    ...(phase === "background-script" ? { defaultTools: ["+codemode"] } : {}),
    // tool_search is how a child loads a tool that its settings keep out of its requests.
    ...(exposure ? { defaultTools: ["+tool_search"], ...exposure.user } : {}),
  }),
);
if (exposure) {
  fs.writeFileSync(path.join(cwd, ".pi/settings.json"), JSON.stringify(exposure.project));
}
if (phase.startsWith("command-polling")) {
  process.env.SINGLE_AGENT_COMMAND_IO = "1";
}
if (phase === "bash-seed") {
  process.env.SINGLE_AGENT_COMMAND_IO = "1";
  process.env.SINGLE_AGENT_PARENT_EOF = "1";
}
if (phase === "usage") {
  process.env.SINGLE_AGENT_JOURNAL_IO = "1";
}
if (phase.startsWith("park")) {
  process.env.SINGLE_AGENT_PARK_CLOCK = phase;
}
// Every native change notification is lost: only bounded recovery can observe publication.
const lostHints = { watches: 0 };
if (phase === "dropped-hints") {
  process.env.SINGLE_AGENT_DROP_HINTS = "1";
  const watch = fs.watch;
  // A real watcher whose change listener never runs.
  fs.watch = (target, options) => {
    lostHints.watches++;
    return watch(target, typeof options === "function" ? {} : (options ?? {}), () => {
      // Intentionally discard native change hints; recovery must observe publication.
    });
  };
  syncBuiltinESMExports();
}
const sdk = await loadSDK(sdkRoot);
const { fauxProvider, fauxAssistantMessage, InMemoryCredentialStore } = await loadNativeAI(sdkRoot);
/** @type {typeof import("../../src/agent/index.ts")} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const agentModule = await import(pathToFileURL(path.join(repo, "dist/agent/index.js")).href);
const agents = agentModule.default;
// These modules are already dependencies of the compiled entry; keep one typed namespace per artifact.
/** @type {typeof import("../../src/agent/process.ts")} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { ensureActor, ownIdentity } = await import(
  pathToFileURL(path.join(repo, "dist/agent/process.js")).href
);
/** @type {typeof import("../../src/pi-intercom/session-targets.ts")} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { nativePeerId } = await import(
  pathToFileURL(path.join(repo, "dist/pi-intercom/session-targets.js")).href
);
/** @type {typeof Storage} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { enqueue, write } = await import(
  pathToFileURL(path.join(repo, "dist/agent/storage.js")).href
);
/** @type {typeof import("../../src/pi-intercom/index.ts") | undefined} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const intercomModule = ["park-wake-outcome", "park-sdk-outcome"].includes(phase)
  ? await import(pathToFileURL(path.join(repo, "dist/pi-intercom/index.js")).href)
  : undefined;
const intercom = intercomModule?.default;
// `--no-session` parents: Pi keeps the native transcript only in memory and reports no session file.
const sessionless = phase.endsWith("-sessionless");
/** Verified shell family roots recorded by the native launcher. */
const FamilySchema = obj({ pid: int(), descendant: int() }, { open: true });
/** Seed record an earlier phase pins for later recovery. */
const SeedSchema = obj(
  {
    runId: opt(str()),
    sessionId: opt(str()),
    sessionFile: opt(str()),
    pid: opt(int()),
    childPid: opt(int()),
    family: opt(FamilySchema),
    nativeHeader: opt(str()),
    legacyId: opt(str()),
    contributions: opt(unknown()),
    bystanderPid: opt(int()),
  },
  { open: true },
);
/**
 * @template T
 * @param {import("@earendil-works/pi-schema").Schema<T> | import("@earendil-works/pi-schema").Validator<T>} schema
 * @param {string | object} source
 * @returns {T}
 */
const parseValidated = (schema, source) => {
  /** @type {unknown} */
  const value = typeof source === "string" ? JSON.parse(source) : source;
  assertValid(schema, value);
  return value;
};
const SettingsExtensionsValidator = compile(obj({ extensions: arr(str()) }, { open: true }));
const seedFile = path.join(root, "seed.json");
const seed = fs.existsSync(seedFile)
  ? parseValidated(SeedSchema, fs.readFileSync(seedFile, "utf8"))
  : undefined;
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
          (entry) => entry.customType === customType && identity(customType, entry.details) === id,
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
    process.env.SINGLE_AGENT_CWD_OWNER ??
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
          if(!ctx || r.sessionManager!==ctx.sessionManager || ${JSON.stringify(invalid)}==='missing-resolver' || ${JSON.stringify(invalid)}==='wrong-owner') return;
          if(event==='set' && ${JSON.stringify(invalid)}==='missing-setter') return;
          r.result={cwd:ctx.cwd,...(${JSON.stringify(invalid)}==='error'?{error:'CWD_OWNER_CONTROLLED_ERROR'}:{})};
          if(event==='set' && ${JSON.stringify(invalid)}!=='wrong-directory') r.result={cwd:r.path};
          if(event==='set' && ${JSON.stringify(invalid)}==='wrong-directory') r.result={cwd:${JSON.stringify(cwd)}};
        });
      }
    `,
    );
  } else if (process.env.SINGLE_AGENT_CWD_OWNER !== undefined) {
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
/** @type {{ events: { emit: (event: string, payload: unknown) => void } } | undefined} */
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
const until = async (
  /** @type {() => boolean | Promise<boolean>} */ predicate,
  /** @type {string} */ why,
) => {
  const deadline = Date.now() + 15000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, why);
    // Poll an actual native/filesystem publication, never elapsed time as proof.
    await delay(20);
  }
};
// Raw OS observation, independent of the controller's process identity reader.
const processView = (/** @type {number} */ pid) => {
  if (process.platform === "linux") {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // Fields after comm start at state; pgrp and starttime are stat fields 5 and 22.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { birth: fields[19], group: Number(fields[2]) };
  }
  const fields = spawnSync("ps", ["-p", String(pid), "-o", "lstart=", "-o", "pgid="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  })
    .stdout.trim()
    .split(/\s+/);
  return { birth: fields.slice(0, -1).join(" "), group: Number(fields.at(-1)) };
};
// Leave full seconds beyond publication for conservative native birth bounds, including
// Android's elapsed-second/tick uncertainty. Actual birth/group observations follow this wait.
const nextBirthSecond = () =>
  delay((process.platform === "android" ? 3020 : 2020) - (Date.now() % 1000));
// Child telemetry is append-only; only newline-terminated frames are published.
const publishedRecords = (/** @type {string} */ name) =>
  fs
    .readFileSync(path.join(root, name), "utf8")
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map((text) => {
      /** @type {unknown} */
      const value = JSON.parse(text);
      return value;
    });
/** @returns {import("@earendil-works/pi-schema").Static<typeof RequestRecordSchema>[]} */
const requests = () =>
  fs.existsSync(path.join(root, "requests.jsonl"))
    ? publishedRecords("requests.jsonl").map(validating(RequestRecordSchema))
    : [];
/**
 * @param {import("@earendil-works/pi-coding-agent").SessionEntry} entry
 * @returns {entry is import("@earendil-works/pi-coding-agent").SessionMessageEntry & {
 *   message: import("@earendil-works/pi-ai").ToolResultMessage,
 * }}
 */
const isToolResultEntry = (entry) =>
  entry.type === "message" && entry.message.role === "toolResult";
/**
 * @param {import("@earendil-works/pi-coding-agent").SessionEntry} entry
 * @returns {entry is import("@earendil-works/pi-coding-agent").CustomMessageEntry}
 */
const isCustomMessageEntry = (entry) => entry.type === "custom_message";
const resultEntries = (/** @type {string} */ id) =>
  manager
    .getEntries()
    .filter(isToolResultEntry)
    .filter((entry) => entry.message.toolCallId === id);
const notices = () =>
  manager
    .getEntries()
    .filter(isCustomMessageEntry)
    .filter((entry) => entry.customType === "agent-completion");
const call = async (
  /** @type {string} */ name,
  /** @type {import("@earendil-works/pi-ai").JsonObject} */ args,
  /** @type {string} */ id,
  /** @type {import("@earendil-works/pi-ai").FauxResponseStep} */ response = fauxAssistantMessage(
    "PARENT_LITERAL_FINISHED",
  ),
) => {
  faux.setResponses([
    fauxAssistantMessage(
      [
        {
          type: "toolCall",
          id,
          name,
          arguments: args,
        },
      ],
      {
        stopReason: "toolUse",
      },
    ),
    response,
  ]);
  await session.prompt(`Fixture native tool invocation ${id}`);
  await session.waitForIdle();
  assert.equal(resultEntries(id).length, 1);
  const [found] = resultEntries(id);
  assert.ok(found !== undefined, `expected the tool result for ${id}`);
  return found.message;
};
// Exact usage the child provider fixture stamps on every native assistant turn.
const childTurnUsage = {
  input: 3,
  output: 5,
  cacheRead: 13,
  cacheWrite: 1,
  totalTokens: 22,
  reasoning: 2,
  cacheWrite1h: 1,
  cost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
};
const runsTool = () => {
  const tool = session.agent.state.tools.find((candidate) => candidate.name === "agent_runs");
  assert.ok(tool !== undefined, "expected the agent_runs tool");
  return tool;
};
async function assertLocalActorAcrossReload(/** @type {string} */ id) {
  const pid = firstRequest().pid;
  const processFile = path.join(runDir(id), "actor.lock/process.json");
  const claim = readValidated(ActorIdentitySchema, processFile);
  const attachmentFile = path.join(path.dirname(runDir(id)), "attachment.json");
  const oldAttachment = readValidated(AttachmentSchema, attachmentFile);
  await until(
    () => actorTicks().some((tick) => tick.pid === pid),
    "the actor has checked the parent and its periodic check clock is now held",
  );
  await session.reload();
  const currentAttachment = readValidated(AttachmentSchema, attachmentFile);
  assert.notEqual(currentAttachment.generation, oldAttachment.generation);
  assert.equal(currentAttachment.pid, oldAttachment.pid);
  assert.equal(typeof oldAttachment.lifetime, "string");
  assert.equal(currentAttachment.lifetime, oldAttachment.lifetime);

  const probes = mock.method(process, "kill");
  try {
    const signal = new AbortController().signal;
    const inspect = await runsTool().execute(
      "reload-inspect",
      { action: "inspect", id: id },
      signal,
    );
    const listed = await runsTool().execute("reload-list", { action: "list" }, signal);
    assert.equal(runDetails(inspect).process?.live, true);
    assert.equal(runsDetails(listed).runs.find((run) => run.id === id)?.status, "running");
    const birthProbes = () =>
      probes.mock.calls.filter(({ arguments: [target, kind] }) => target === pid && kind === 0)
        .length;
    assert.equal(birthProbes(), 0, "list and inspect reuse the local handle across reload");

    // The same PID under a different actor generation must use native birth verification.
    try {
      write(processFile, { ...claim, token: "different-generation" });
      const other = await runsTool().execute("other-generation", { action: "list" }, signal);
      assert.equal(runsDetails(other).runs.find((run) => run.id === id)?.status, "running");
      assert.ok(birthProbes() > 0, "a different token does not inherit a handle verdict");
    } finally {
      write(processFile, claim);
    }
  } finally {
    probes.mock.restore();
  }
}
const delegateTool = () => {
  const tool = session.agent.state.tools.find((candidate) => candidate.name === "delegate");
  assert.ok(tool !== undefined, "expected the delegate tool");
  return tool;
};
// Observe the canonical completion the parent actually receives, then inspect without a model turn.
const settled = async (
  /** @type {import("@earendil-works/pi-ai").ToolResultMessage | import("@earendil-works/pi-agent-core").AgentToolResult<unknown> | string} */ receipt,
  /** @type {string} */ why = "canonical native completion reaches the parent",
) => {
  if (typeof receipt !== "string" && receipt.isError === true) {
    return receipt; // a rejected launch has no completion to observe
  }
  const id = typeof receipt === "string" ? receipt : runDetails(receipt).id;
  await until(
    () =>
      notices().some((notice) => isCompletionIdentity(notice.details) && notice.details.id === id),
    why,
  );
  await session.waitForIdle();
  const signal = new AbortController().signal;
  return await runsTool().execute(`settled-${id}`, { action: "inspect", id }, signal);
};
const childRegistered = async (/** @type {string} */ id) => {
  /** @type {typeof import("../../src/pi-intercom/broker/client.ts")} */
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
  const { IntercomClient } = await import(
    pathToFileURL(path.join(repo, "dist/pi-intercom/broker/client.js")).href
  );
  const probe = new IntercomClient();
  try {
    await registeredSession(
      probe,
      readValidated(LaunchSchema, path.join(runDir(id), "launch.json")).sessionId,
      {
        observer: {
          name: "registration-probe",
          cwd,
          model: "none",
          rootSessionId: manager.getSessionId(),
        },
        timeoutMs: 15000,
      },
    );
  } finally {
    await probe.disconnect();
  }
};
const runDir = (/** @type {string} */ id) =>
  path.join(agentDir, "sessions/agent-runs", manager.getSessionId(), id);
/**
 * Reads fixture-authored JSON as unknown; callers validate the shape they expect.
 * @param {string} file
 * @returns {unknown}
 */
/**
 * @typedef {object} CompletionIdentity
 * @property {string | undefined} id
 * @property {string | undefined} receipt
 * @property {{ key?: string } | undefined} completion
 */
/** Published provider requests carry the child's pid with each model request. */
const RequestRecordSchema = obj(
  {
    prompt: opt(str()),
    pid: int(),
    model: opt(str()),
    thinking: opt(str()),
    nativeThinking: str(),
    root: opt(str()),
    parent: opt(str()),
    cwd: opt(str()),
    context: opt(unknown()),
    tools: opt(arr(str())),
    declared: opt(arr(str())),
  },
  { open: true },
);
/**
 * @param {unknown} value
 * @returns {value is CompletionIdentity}
 */
const isCompletionIdentity = (value) => {
  if (!isRecord(value)) {
    return false;
  }
  const completion = value.completion;
  return (
    (value.id === undefined || typeof value.id === "string") &&
    (value.receipt === undefined || typeof value.receipt === "string") &&
    (completion === undefined || (isRecord(completion) && typeof completion.key === "string"))
  );
};
/** Reads and validates an actor lock's process record. */
const readActorIdentity = (/** @type {string} */ directory) =>
  readValidated(ActorIdentitySchema, path.join(directory, "actor.lock/process.json"));
/**
 * @template T
 * @param {import("@earendil-works/pi-schema").Schema<T> | import("@earendil-works/pi-schema").Validator<T>} schema
 * @param {string} file
 * @returns {T}
 */
const readValidated = (schema, file) => parseValidated(schema, fs.readFileSync(file, "utf8"));
/**
 * Journal lines are dynamically shaped; readers validate the entries they select.
 * @param {string} text
 */
const parseJournalLine = (text) => parseValidated(PhysicalEntrySchema, text);
/**
 * @template T
 * @param {import("@earendil-works/pi-schema").Schema<T>} schema
 * @returns {(record: unknown) => T}
 */
const validating = (schema) => {
  const validator = compile(schema);
  return (record) => {
    assertValid(validator, record);
    return record;
  };
};
/** Actor identity recorded in an actor lock by the native launcher. */
const ActorIdentitySchema = obj(
  {
    token: str(),
    pid: int(),
    identity: opt(str()),
  },
  { open: true },
);
/** A published shell ledger record. */
const ShellRecordSchema = obj(
  {
    pid: int(),
    token: str(),
    identity: opt(str()),
    clock: opt(obj({ namespace: str() }, { open: true })),
  },
  { open: true },
);
/** Use the owning launch contract after clearing inherited child-host environment. */
const {
  attachmentSchema: AttachmentSchema,
  launchSchema: LaunchSchema,
  telemetrySchema: TelemetrySchema,
  wakeFailureSchema,
} = await import("../../src/agent/contracts.ts");
/** The agent_runs tool records run inventories in its result details. */
const RunResultDetailsSchema = obj(
  {
    id: str(),
    sessionId: str(),
    status: opt(str()),
    sessionFile: opt(str()),
    model: opt(str()),
    thinking: opt(str()),
    command: opt(str()),
    receipt: opt(str()),
    stopRequest: opt(str()),
    stopAcknowledged: opt(bool()),
    parentSession: opt(str()),
    note: opt(str()),
    flag: opt(str()),
    completed: opt(bool()),
    telemetry: opt(TelemetrySchema),
    lastWakeFailure: opt(obj({ at: opt(num()), reason: opt(str()) }, { open: true })),
    contributions: opt(arr(obj({ id: str(), usage: unknown() }, { open: true }))),
    output: opt(obj({ text: str(), nextOffset: opt(int()) }, { open: true })),
    nativeReceipt: opt(nullable(str())),
    cwd: opt(str()),
    process: opt(
      obj(
        {
          live: opt(bool()),
          state: opt(str()),
          exitKnown: opt(bool()),
          exit: opt(
            nullable(
              obj(
                {
                  pid: opt(int()),
                  code: opt(nullable(int())),
                  signal: opt(nullable(str())),
                },
                { open: true },
              ),
            ),
          ),
        },
        { open: true },
      ),
    ),
    result: opt(
      obj(
        {
          status: opt(str()),
          error: opt(str()),
          terminalEntryId: opt(str()),
          contributions: opt(arr(obj({ id: str(), usage: unknown() }, { open: true }))),
          accountingPending: opt(obj({ terminalCandidate: opt(str()) }, { open: true })),
          accountingError: opt(unknown()),
        },
        { open: true },
      ),
    ),
    context: opt(unknown()),
    guidance: opt(arr(obj({ state: opt(str()) }, { open: true }))),
    readOnly: opt(bool()),
    waiting: opt(
      obj(
        {
          since: num(),
          work: arr(obj({ id: str(), description: str() }, { open: true })),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
const RunResultDetailsValidator = compile(RunResultDetailsSchema);
/** The validated agent_runs result details of a fixture tool result message. */
const runDetails = (/** @type {{ details?: unknown }} */ receipt) => {
  assertValid(RunResultDetailsValidator, receipt.details);
  return receipt.details;
};
/** The agent_runs list inventory recorded in a fixture tool result's details. */
const RunsInventorySchema = obj(
  {
    runs: arr(
      obj(
        {
          id: str(),
          sessionId: str(),
          completed: bool(),
          telemetry: opt(TelemetrySchema),
          status: opt(str()),
          guidance: opt(arr(obj({ state: opt(str()) }, { open: true }))),
        },
        { open: true },
      ),
    ),
    nextOffset: opt(int()),
    total: opt(int()),
  },
  { open: true },
);
const RunsInventoryValidator = compile(RunsInventorySchema);
/** The digest the inventory phase's codemode script returns for its parsed list result. */
const ScriptInventorySchema = obj(
  {
    type: str(),
    bytes: int(),
    total: int(),
    offset: int(),
    nextOffset: opt(int()),
    ids: arr(str()),
    guidance: arr(arr(unknown())),
    fields: arr(str()),
    running: obj(
      {
        id: str(),
        name: opt(str()),
        status: str(),
        completed: bool(),
        process: obj({ live: bool() }, { open: true }),
      },
      { open: true },
    ),
    hasOutput: bool(),
    hasPrompt: bool(),
  },
  { open: true },
);
const runsDetails = (/** @type {{ details?: unknown }} */ receipt) => {
  assertValid(RunsInventoryValidator, receipt.details);
  return receipt.details;
};
/** Canonical usage and continuation accounting retained in saved results and tool details. */
const UsageResultSchema = obj(
  {
    contributions: arr(obj({ id: str(), usage: unknown() }, { open: true })),
    id: str(),
    owner: str(),
    status: str(),
    endedAt: unknown(),
    terminalEntryId: str(),
  },
  { open: true },
);
const UsageResultDetailsSchema = obj(
  {
    sessionId: str(),
    sessionFile: str(),
    result: UsageResultSchema,
  },
  { open: true },
);
const UsageResultDetailsValidator = compile(UsageResultDetailsSchema);
const usageDetails = (/** @type {{ details?: unknown }} */ receipt) => {
  assertValid(UsageResultDetailsValidator, receipt.details);
  return receipt.details;
};
/** Native actor start records published by the runtime under test. */
const NativeStartSchema = obj({ pid: int(), sessionId: str() }, { open: true });
const nativeStarts = () =>
  publishedRecords("native-actor-starts.jsonl").map(validating(NativeStartSchema));
/** Actor tick records published by the runtime under test. */
const ActorTickSchema = obj({ pid: int(), parentBirthReads: int() }, { open: true });
const actorTicks = () => publishedRecords("actor-ticks.jsonl").map(validating(ActorTickSchema));
/** Command poll records published by the runtime under test. */
const CommandPollSchema = obj(
  {
    pid: int(),
    reads: arr(
      obj(
        {
          file: opt(str()),
          position: opt(int()),
          count: opt(int()),
          pid: opt(int()),
          opens: opt(int()),
          bytes: opt(int()),
        },
        { open: true },
      ),
    ),
  },
  { open: true },
);
/** Shell poll records published by the runtime under test. */
const ShellPollSchema = obj(
  {
    scans: int(),
    opens: arr(str()),
  },
  { open: true },
);
const commandPolls = () =>
  publishedRecords("command-polls.jsonl").map(validating(CommandPollSchema));
const shellPolls = () => publishedRecords("shell-polls.jsonl").map(validating(ShellPollSchema));
/** Journal read records published by the runtime under test. */
const JournalReadSchema = obj(
  {
    file: str(),
    pid: int(),
    position: opt(nullable(int())),
    count: int(),
  },
  { open: true },
);
const journalReads = () =>
  publishedRecords("journal-reads.jsonl").map(validating(JournalReadSchema));
/** The single published request carrying the given prompt, asserted loudly. */
/** @returns {import("@earendil-works/pi-schema").Static<typeof RequestRecordSchema>} */
const requestFor = (/** @type {string} */ prompt) => {
  const found = requests().find((request) => request.prompt === prompt);
  assert.ok(found !== undefined, `expected a published request for ${prompt}`);
  return found;
};
/** The first published request, asserted loudly. */
const firstRequest = () => {
  const [found] = requests();
  assert.ok(found !== undefined, "expected a published request");
  return found;
};
/** The most recent published request, asserted loudly. */
/** @returns {import("@earendil-works/pi-schema").Static<typeof RequestRecordSchema>} */
const lastRequest = () => {
  const found = requests().at(-1);
  assert.ok(found !== undefined, "expected a published request");
  return found;
};
/** The active run id, asserted loudly. */
const currentRunId = () => {
  assert.ok(runId !== undefined, "expected an active run id");
  return runId;
};
/** Parked-authority metadata recorded at handoff. */
const ParkedAuthoritySchema = obj(
  {
    state: str(),
    digest: str(),
    sessionId: str(),
    leafId: str(),
  },
  { open: true },
);
/** Parked run metadata recorded at handoff. */
const ParkedRunSchema = obj({ token: str(), state: str() }, { open: true });
/** Preparation-fault evidence retained by the runtime. */
const FaultSchema = obj({ file: str(), retained: str() }, { open: true });
/** A queued native command record. */
const CommandRecordSchema = obj(
  {
    prompt: opt(str()),
    action: opt(str()),
    actorToken: opt(str()),
  },
  { open: true },
);
/** A published nested tool result. */
const NestedResultSchema = obj({ isError: bool() }, { open: true });
/** Session journal entries in retained fault evidence. */
const JournalEntrySchema = obj(
  {
    type: opt(str()),
    parentSession: opt(str()),
    cacheSessionId: opt(str()),
    message: opt(obj({ role: opt(str()) }, { open: true })),
  },
  { open: true },
);
/**
 * @param {import("@earendil-works/pi-coding-agent").SessionEntry} entry
 * @returns {entry is import("@earendil-works/pi-coding-agent").SessionMessageEntry & {
 *   message: import("@earendil-works/pi-ai").AssistantMessage,
 * }}
 */
const isAssistantEntry = (entry) => entry.type === "message" && entry.message.role === "assistant";
/** The first completion notice's content, asserted loudly. */
const noticeContent = () => {
  const notice = notices()[0];
  assert.ok(notice !== undefined, "expected the completion notice");
  assert.ok(typeof notice.content === "string", "expected a text completion notice");
  return notice.content;
};
/** The completion notice for a run, asserted loudly. */
const completionNotice = (/** @type {string} */ id) => {
  const notice = notices().find(
    (entry) => isCompletionIdentity(entry.details) && entry.details.id === id,
  );
  assert.ok(notice !== undefined, `expected the completion notice for ${id}`);
  assert.ok(typeof notice.content === "string", "expected a text completion notice");
  return notice.content;
};
/** The leading text block of a receipt, asserted loudly. */
const contentText = (/** @type {{ content: { type?: string, text?: string }[] }} */ receipt) => {
  const [first] = receipt.content;
  assert.ok(first !== undefined && first.type === "text", "expected a text content block");
  return first.text ?? "";
};
/** Intercom entries in a child journal. */
const IntercomJournalEntrySchema = obj(
  {
    type: opt(str()),
    customType: opt(str()),
    details: obj(
      { message: obj({ content: obj({ text: str() }, { open: true }) }, { open: true }) },
      { open: true },
    ),
  },
  { open: true },
);
/** Completion notice entries published in a native session journal. */
const CompletionNoticeSchema = obj(
  {
    type: opt(str()),
    customType: opt(str()),
    details: obj(
      {
        id: str(),
        owner: opt(str()),
        completed: opt(bool()),
        result: opt(
          obj({ id: str(), owner: str(), status: str(), endedAt: num() }, { open: true }),
        ),
      },
      { open: true },
    ),
  },
  { open: true },
);
/** An admission receipt for a queued native command. */
const AdmissionSchema = obj(
  {
    id: opt(str()),
    action: opt(str()),
    runId: opt(str()),
    state: opt(oneOf(["accepted", "stale"])),
    at: opt(num()),
  },
  { open: true },
);
/** A recorded actor exit event. */
const ExitSchema = obj({ code: opt(int()) }, { open: true });
/** A run's recorded result summary. */
const ResultSchema = obj(
  {
    status: str(),
    terminalEntryId: opt(str()),
    contributions: opt(arr(unknown())),
    accountingPending: opt(obj({ terminalCandidate: opt(str()) }, { open: true })),
    accountingError: opt(str()),
  },
  { open: true },
);
/** A recorded native spawn failure. */
const SpawnErrorSchema = obj({ error: str() }, { open: true });
/** A delayed read marker file. */
const DelayedReadSchema = obj({ file: str() }, { open: true });
/** A run's recorded successor run id. */
const SuccessorSchema = obj({ id: str() }, { open: true });
/** A run's readiness record. */
const ReadySchema = obj({ token: str(), pid: opt(int()) }, { open: true });
/** An actor lock's claim record. */
const ClaimSchema = obj({ token: str() }, { open: true });
/** Agent settings written by the fixture and runtime. */
const SettingsSchema = obj(
  {
    extensions: arr(str()),
    defaultProjectTrust: opt(str()),
  },
  { open: true },
);
/** Session journal header line: type, working directory, session id. */
const SessionHeaderSchema = obj(
  {
    type: opt(str()),
    cwd: opt(str()),
    id: opt(str()),
  },
  { open: true },
);
/** Physical session journal entries written by the runtime. */
const PhysicalEntrySchema = obj(
  {
    type: opt(str()),
    id: opt(str()),
    customType: opt(str()),
    details: opt(unknown()),
    message: opt(obj({ role: opt(str()) }, { open: true })),
  },
  { open: true },
);
const StatusSchema = obj({ status: str() }, { open: true });
const ExitOutcomeSchema = obj(
  {
    code: nullable(int()),
    signal: nullable(str()),
  },
  { open: true },
);
const NumericExitOutcomeSchema = obj(
  {
    code: nullable(num()),
    signal: nullable(str()),
  },
  { open: true },
);
const ResultEnvelopeSchema = obj({ result: unknown() }, { open: true });
const publishedFiles = (/** @type {string} */ directory) =>
  fs.readdirSync(directory).filter((name) => name.endsWith(".json"));
/** Parked authority is the digest of every saved byte, read without waking the child. */
async function parkedAuthority(/** @type {string} */ parked, /** @type {string} */ id) {
  if (phase === "park-pruned") {
    await pruneParkedFixture(parked, id);
    return;
  }
  if (phase !== "park") {
    return;
  }
  const authority = readValidated(ParkedAuthoritySchema, parked);
  const original = fs.readFileSync(authority.state);
  assert.equal(authority.digest, createHash("sha256").update(original).digest("hex"));
  const snapshot = parseValidated(
    obj({ journal: obj({ entryCount: int() }, { open: true }) }, { open: true }),
    original.toString("utf8"),
  );
  assert.ok(snapshot.journal.entryCount > 0);
  assert.equal(Object.hasOwn(snapshot, "entries"), false);
  assert.ok(original.length < 96 * 1024, "the save must not duplicate the journal's large entries");
  /** @type {unknown} */
  const parkingModule = await import(pathToFileURL(path.join(repo, "dist/shared/parking.js")).href);
  assert.ok(isRecord(parkingModule));
  const { PARKED_HISTORY } = parkingModule;
  assert.ok(typeof PARKED_HISTORY === "string");
  const history = () => {
    /** @type {Promise<{ getBranch: () => unknown }> | { getBranch: () => unknown } | undefined} */
    let found;
    assert.ok(agentAPI !== undefined, "expected the parent extension API");
    agentAPI.events.emit(PARKED_HISTORY, {
      peer: nativePeerId(authority.sessionId),
      reply: (
        /** @type {Promise<{ getBranch: () => unknown }> | { getBranch: () => unknown } | undefined} */ reply,
      ) => {
        found = reply;
      },
    });
    assert.ok(found !== undefined, "expected a history reply");
    return found;
  };
  const starts = () => nativeStarts().length;
  assert.match(JSON.stringify((await history()).getBranch()), /CHILD_LITERAL_RESULT:PARK_FIRST/);
  // Pad with valid JSON whitespace to exercise the whole-file digest across multiple read chunks.
  const padded = Buffer.concat([original, Buffer.alloc(3 * 64 * 1024, " ")]);
  const writeAuthority = (/** @type {string} */ digest) =>
    fs.writeFileSync(parked, JSON.stringify({ ...authority, digest }));
  writeAuthority(createHash("sha256").update(padded).digest("hex"));
  fs.writeFileSync(authority.state, padded);
  assert.match(JSON.stringify((await history()).getBranch()), /CHILD_LITERAL_RESULT:PARK_FIRST/);
  padded[padded.length - 1] = 9;
  fs.writeFileSync(authority.state, padded);
  assert.ok(sdk.readWorkingSession !== undefined, "parked history requires native working state");
  assert.equal(sdk.readWorkingSession(authority.state).leafId, authority.leafId);
  await assert.rejects(async () => history(), /not this child's saved generation/);
  assert.equal(starts(), 1, "parked reads never wake the child");
  await gitRollout(parked, id, original);
}

/** A required extension fails after native open; pi update then replaces that checkout. */
async function gitRollout(
  /** @type {string} */ parked,
  /** @type {string} */ id,
  /** @type {Buffer} */ original,
) {
  const { launchAt } = await import("../../src/agent/storage.ts");
  const { parkedState } = await import("../../src/agent/parking.ts");
  const { childServiceOptions } = await import("../../src/agent/child-runtime.ts");
  const dir = runDir(id);
  const base = path.dirname(dir);
  const authority = readValidated(ParkedRunSchema, parked);
  const launchFile = path.join(dir, "launch.json");
  const launch = readValidated(LaunchSchema, launchFile);
  const retired = path.join(root, ".pi-git-Ab12Cd");
  const live = path.join(root, "pi-subagents");
  const entry = path.join(retired, "dist/index.js");
  const required = path.join(live, "required.js");
  fs.mkdirSync(retired);
  fs.symlinkSync(path.join(repo, "dist"), path.join(retired, "dist"), "dir");
  fs.mkdirSync(`${retired}.state`);
  fs.writeFileSync(`${retired}.state/owner`, "pi-subagents");
  fs.writeFileSync(`${retired}.state/stamp`, "");
  fs.symlinkSync(path.basename(retired), live, "dir");
  fs.writeFileSync(required, 'throw new Error("fixture checkout failed to load");');
  write(launchFile, { ...launch, entry });
  const snapshot = parseValidated(
    obj({ launch: obj({ extensions: arr(str()) }, { open: true }) }, { open: true }),
    original.toString("utf8"),
  );
  snapshot.launch.extensions = [entry, required];
  const bytes = Buffer.from(JSON.stringify(snapshot));
  fs.writeFileSync(authority.state, bytes);
  write(parked, { ...authority, digest: createHash("sha256").update(bytes).digest("hex") });
  await ensureActor(base, launchAt(base, id, launch.owner));
  const failed = readActorIdentity(dir);
  const witnessFile = path.join(dir, `wake-failure-${failed.token}.json`);
  await until(() => fs.existsSync(witnessFile), "post-open resource failure");
  const witness = readValidated(wakeFailureSchema, witnessFile);
  assert.match(witness.reason, /fixture checkout failed to load/);
  assert.deepEqual(witness.beforeOpen, { actorToken: failed.token, parkedToken: authority.token });
  await waitForFailedRestore(failed.pid);

  const current = path.join(root, ".pi-git-Ef34Gh");
  fs.mkdirSync(current);
  fs.mkdirSync(`${current}.state`);
  fs.writeFileSync(`${current}.state/owner`, "pi-subagents");
  fs.writeFileSync(`${current}.state/stamp`, "");
  fs.symlinkSync(path.join(repo, "dist"), path.join(current, "dist"), "dir");
  fs.unlinkSync(live);
  fs.symlinkSync(path.basename(current), live, "dir");
  fs.writeFileSync(required, "export default function () {}");
  assert.equal(launchAt(base, id, launch.owner).entry, path.join(live, "dist/index.js"));
  // The next update prunes the old checkout and its selector metadata together.
  fs.rmSync(retired, { recursive: true });
  fs.rmSync(`${retired}.state`, { recursive: true });
  const updated = launchAt(base, id, launch.owner);
  assert.equal(updated.entry, runtimeEntry());
  const state = parkedState(dir, updated, sdk.readWorkingSession);
  assert.ok(state);
  const options = childServiceOptions(sdk, updated, state.saved);
  assert.equal(recordAt(options, "workingSession"), state.saved);
  assert.deepEqual(recordAt(state.saved, "launch")?.extensions, [updated.entry, required]);
  assert.deepEqual(options.resourceLoaderOptions.additionalExtensionPaths, [updated.entry]);
  assert.deepEqual(fs.readFileSync(authority.state), bytes);
}
async function pruneParkedFixture(/** @type {string} */ parked, /** @type {string} */ id) {
  const { state } = readValidated(ParkedAuthoritySchema, parked);
  const dir = runDir(id);
  const launch = readValidated(LaunchSchema, path.join(dir, "launch.json"));
  const runs = path.dirname(path.dirname(dir));
  await until(
    () => !fs.existsSync(path.join(dir, "actor.lock", "parking.json")),
    "the reaper retires the parking fence",
  );
  assert.ok(fs.existsSync(path.join(dir, "result.json")), "the saved run is settled");
  assert.ok(fs.existsSync(path.join(dir, "commands", `${id}.json`)));
  assert.ok(fs.existsSync(path.join(dir, "admissions", `${id}.json`)));
  const journal = fs.readFileSync(launch.sessionFile);
  fs.utimesSync(state, 1, 1);
  const stdout = childProcess.execFileSync(
    process.execPath,
    [path.join(repo, "dist/agent/prune-dead-witnesses.js"), "--apply", "--root", runs],
    { encoding: "utf8" },
  );
  assert.match(stdout, /Pruned 1 parking snapshots/);
  assert.equal(fs.existsSync(parked), false);
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(fs.readFileSync(launch.sessionFile), journal);
}
function publishedJournal(/** @type {string} */ sessionFile) {
  // The actor is still writing; only LF-terminated records have been published.
  return fs
    .readFileSync(sessionFile, "utf8")
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map(parseJournalLine);
}
function intercomTexts(/** @type {string} */ sessionFile) {
  return publishedJournal(sessionFile)
    .filter((entry) => entry.type === "custom_message" && entry.customType === "intercom_message")
    .map((entry) => parseValidated(IntercomJournalEntrySchema, entry).details.message.content.text);
}
async function failedWake(
  /** @type {string} */ parked,
  /** @type {string} */ childCwd,
  /** @type {string} */ runId,
) {
  const launch = readValidated(LaunchSchema, path.join(runDir(currentRunId()), "launch.json"));
  const names = () =>
    publishedJournal(launch.sessionFile).filter((entry) => entry.type === "session_info");
  const before = names();
  assert.ok(before.length > 0, "the named child has a recorded session name");
  const peer = nativePeerId(launch.sessionId);
  const unavailable = `${childCwd}-unavailable`;
  fs.renameSync(childCwd, unavailable);
  try {
    let previousFailureAt = 0;
    for (const id of ["first", "second"]) {
      // Each send must record its failed wake before the next explicit wake.
      const sent = await call(
        "intercom",
        { action: "send", to: peer, message: `wake-outcome-${id}` },
        `wake-outcome-${id}`,
      );
      assert.equal(sent.isError, false, JSON.stringify(sent));
      let observedFailureAt = previousFailureAt;
      await until(async () => {
        const inspection = await runsTool().execute(
          `wake-inspect-${id}`,
          { action: "inspect", id: runId },
          new AbortController().signal,
        );
        const failure = runDetails(inspection).lastWakeFailure;
        if (
          failure !== undefined &&
          typeof failure.at === "number" &&
          failure.at > previousFailureAt &&
          /saved working directory.*unavailable/i.test(failure.reason ?? "")
        ) {
          observedFailureAt = failure.at;
          return true;
        }
        return false;
      }, `wake failure recorded for ${id}`);
      previousFailureAt = observedFailureAt;
    }
    const inspection = await runsTool().execute(
      "wake-inspect",
      { action: "inspect", id: runId },
      new AbortController().signal,
    );
    assert.match(
      runDetails(inspection).lastWakeFailure?.reason ?? "",
      /saved working directory.*unavailable/i,
    );
    assert.match(contentText(inspection), /last wake failure/i);
    assert.equal(fs.existsSync(parked), true, "a failed wake retains the exact saved state");
  } finally {
    fs.renameSync(unavailable, childCwd);
  }
  fs.rmSync(path.join(root, "advance-clock"), { force: true });
  const retry = await call(
    "intercom",
    { action: "send", to: peer, message: "wake-outcome-retry" },
    "wake-outcome-retry",
  );
  assert.equal(retry.isError, false, JSON.stringify(retry));
  await until(
    () => intercomTexts(launch.sessionFile).includes("wake-outcome-retry"),
    "restored child publishes retained input",
  );
  assert.deepEqual(
    names(),
    before,
    "a parked wake restores the moved session without reinitializing its name",
  );
  assert.deepEqual(
    intercomTexts(launch.sessionFile).filter((text) => text.startsWith("wake-outcome-")),
    ["wake-outcome-first", "wake-outcome-second", "wake-outcome-retry"],
  );
}
async function waitForFailedRestore(/** @type {number} */ pid) {
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return hasErrorCode(error, "ESRCH");
    }
  }, "the failed restore's exact process exits");
}
async function failedSdkWake(/** @type {string} */ parked, /** @type {string} */ runId) {
  const launch = readValidated(LaunchSchema, path.join(runDir(currentRunId()), "launch.json"));
  const saved = readValidated(ParkedRunSchema, parked);
  const peer = nativePeerId(launch.sessionId);
  fs.unlinkSync(sdkLink);
  fs.mkdirSync(sdkLink);
  fs.writeFileSync(
    path.join(sdkLink, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }),
  );
  try {
    const sent = await call(
      "intercom",
      { action: "send", to: peer, message: "wake-sdk-original" },
      "wake-sdk-send",
    );
    assert.equal(sent.isError, false, JSON.stringify(sent));
    await until(async () => {
      const inspection = await runsTool().execute(
        "wake-sdk-wait",
        { action: "inspect", id: runId },
        new AbortController().signal,
      );
      return /selected-sdk/.test(runDetails(inspection).lastWakeFailure?.reason ?? "");
    }, "SDK wake failure recorded");
    const inspection = await runsTool().execute(
      "wake-sdk-inspect",
      { action: "inspect", id: runId },
      new AbortController().signal,
    );
    assert.match(runDetails(inspection).lastWakeFailure?.reason ?? "", /selected-sdk/);
    assert.equal(fs.existsSync(parked), true);

    const processFile = path.join(runDir(currentRunId()), "actor.lock/process.json");
    const failed = readValidated(ActorIdentitySchema, processFile);
    await waitForFailedRestore(failed.pid);
    const witnessFile = path.join(runDir(currentRunId()), `wake-failure-${failed.token}.json`);
    const witness = readValidated(wakeFailureSchema, witnessFile);
    assert.deepEqual(witness.beforeOpen, { actorToken: failed.token, parkedToken: saved.token });
    const originalState = fs.readFileSync(saved.state);
    const base = path.dirname(runDir(currentRunId()));
    fs.unlinkSync(witnessFile);
    await assert.rejects(ensureActor(base, launch), /another actor generation/);
    for (const beforeOpen of [
      { actorToken: "another-actor", parkedToken: saved.token },
      { actorToken: failed.token, parkedToken: "another-parked-generation" },
    ]) {
      fs.writeFileSync(witnessFile, JSON.stringify({ ...witness, beforeOpen }));
      await assert.rejects(ensureActor(base, launch), /another actor generation/);
      assert.deepEqual(
        readValidated(ActorIdentitySchema, processFile),
        failed,
        "ambiguous claim remains untouched",
      );
      assert.deepEqual(fs.readFileSync(saved.state), originalState);
    }
    // Older failed wakes did not record beforeOpen. Only the parked actor may still own readiness.
    write(witnessFile, { ...witness, beforeOpen: undefined });
    const readyFile = path.join(runDir(currentRunId()), "ready.json");
    const ready = fs.readFileSync(readyFile);
    write(readyFile, { token: "another-generation" });
    await assert.rejects(ensureActor(base, launch), /another actor generation/);
    fs.writeFileSync(readyFile, ready);
    try {
      // A matching token is not enough while its current process may still be alive.
      const live = { ...ownIdentity(), token: failed.token };
      fs.writeFileSync(processFile, JSON.stringify(live));
      await ensureActor(base, launch);
      assert.equal(fs.readFileSync(processFile, "utf8"), JSON.stringify(live));
      assert.deepEqual(fs.readFileSync(saved.state), originalState);
    } finally {
      fs.writeFileSync(processFile, JSON.stringify(failed));
    }
  } finally {
    fs.rmSync(sdkLink, { recursive: true });
    fs.symlinkSync(sdkRoot, sdkLink, "dir");
  }
  fs.rmSync(path.join(root, "advance-clock"), { force: true });
  const retry = await call(
    "intercom",
    { action: "send", to: peer, message: "wake-sdk-retry" },
    "wake-sdk-retry",
  );
  assert.equal(retry.isError, false, JSON.stringify(retry));
  await until(
    () => intercomTexts(launch.sessionFile).includes("wake-sdk-retry"),
    "restored child publishes retained input",
  );
  assert.deepEqual(
    intercomTexts(launch.sessionFile).filter((text) => text.startsWith("wake-sdk-")),
    ["wake-sdk-original", "wake-sdk-retry"],
  );
}
/** A text entry of a child's native journal. */
const ChildEntrySchema = obj(
  {
    type: opt(str()),
    id: opt(str()),
    message: opt(obj({ role: opt(str()), content: opt(unknown()) }, { open: true })),
  },
  { open: true },
);
/** The published assistant entries of a run's native journal, with their text. */
const childAssistants = (/** @type {string} */ id) =>
  fs
    .readFileSync(
      readValidated(LaunchSchema, path.join(runDir(id), "launch.json")).sessionFile,
      "utf8",
    )
    .split("\n")
    .slice(0, -1)
    .map((line) => parseValidated(ChildEntrySchema, line))
    .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
    .map((entry) => ({
      id: entry.id,
      text: (isUnknownArray(entry.message?.content) ? entry.message.content : [])
        .map((block) => (isRecord(block) && typeof block.text === "string" ? block.text : ""))
        .join(""),
    }));
const replyText = (/** @type {{ content: { type?: string, text?: string }[] }} */ reply) =>
  reply.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
// The fixture child holds its background work on this file; its shell runs in the project cwd.
const backgroundCommand = "while [ ! -e ../release-job ]; do sleep 0.05; done; echo JOB_DONE";
/** Official Pi: the child has no background_command, and its run ends at the first idle. */
async function withoutBackgroundWork() {
  const model = "single-agent-fixture/literal-model";
  const done = await settled(
    await call("delegate", { prompt: "BACKGROUND_JOB", model }, "background-launch"),
  );
  assert.equal(runDetails(done).status, "completed");
  assert.equal(runDetails(done).output?.text ?? "", "BACKGROUND_INTERIM");
  assert.equal(runDetails(done).waiting, undefined);
  assert.equal(requestFor("BACKGROUND_JOB").tools?.includes("background_command"), false);
  assert.equal(requests().length, 2, "nothing woke the child after its turn");
}
/**
 * The requests of a child that was asked to call the probe tool. Where its settings defer the
 * tool, the first request does not declare it, a tool_search load declares it and nothing
 * else, and the same child then calls it. A host without the `toolExposure` setting ignores
 * the key: every request declares the tool.
 */
function probeCalled(/** @type {boolean} */ declared) {
  const hostExposes =
    typeof Reflect.get(sdk.SettingsManager.prototype, "getToolExposure") === "function";
  if (!hostExposes) {
    fs.writeFileSync(path.join(root, "tool-exposure-unsupported"), "");
  }
  const sent = requests().filter((request) => request.prompt === "EXPOSURE_PROBE");
  const [first = [], second = []] = sent.map((request) => request.declared ?? []);
  assert.deepEqual(
    sent.map((request) => request.declared?.includes("exposure_probe")),
    declared || !hostExposes ? [true, true] : [false, true, true],
  );
  assert.equal(first.includes("tool_search"), true);
  if (!first.includes("exposure_probe")) {
    assert.deepEqual(second.toSorted(), [...first, "exposure_probe"].toSorted());
  }
  assert.match(JSON.stringify(sent.at(-1)?.context), /EXPOSURE_PROBE_CALLED/);
}
/** A waiting run as its parent sees it: the list row, the inspection and the absent result. */
function backgroundRun(/** @type {string} */ id) {
  const model = "single-agent-fixture/literal-model";
  const signal = new AbortController().signal;
  const inspect = () => runsTool().execute("background-inspect", { action: "inspect", id }, signal);
  const row = async () =>
    replyText(await runsTool().execute("background-list", { action: "list" }, signal))
      .split("\n")
      .find((line) => line.startsWith(`${id} `)) ?? "";
  const escaped = (/** @type {string} */ text) => text.replaceAll(/[()[\]$.*|\\]/g, "\\$&");
  const running = `${escaped(`${id} running - ${model} (unnamed)`)}(?: \\[\\d+ turns?, \\d+ compactions?, \\$\\d+\\.\\d{2}\\])? ${escaped("[waiting on ")}`;
  const waitingRow =
    phase === "background-script"
      ? new RegExp(`^${running}"[^"\\n]+"\\]$`)
      : new RegExp(`^${running}${escaped(`${JSON.stringify(backgroundCommand)}]`)}$`);
  return {
    inspect,
    /** The run's recorded wait, once the actor has published one newer than `after`. */
    waiting: async (/** @type {number} */ after, /** @type {string} */ why) => {
      for (const deadline = Date.now() + 15000; ;) {
        const details = runDetails(await inspect());
        if (details.waiting !== undefined && details.waiting.since > after) {
          assert.match(await row(), waitingRow);
          return details.waiting;
        }
        assert.ok(Date.now() < deadline, why);
        await delay(20);
      }
    },
    pending: () => {
      assert.equal(fs.existsSync(path.join(runDir(id), "result.json")), false);
      assert.equal(notices().length, 0);
    },
  };
}
/** Guidance for a waiting run is consumed inside that run, which then waits again. */
async function guideBackgroundWork(
  /** @type {string} */ id,
  /** @type {ReturnType<typeof backgroundRun>} */ run,
  /** @type {number} */ since,
) {
  const guided = await call(
    "agent_runs",
    { action: "continue", id, prompt: "BACKGROUND_GUIDED" },
    "background-guidance",
  );
  assert.equal(runDetails(guided).receipt, "guidance");
  await run.waiting(since, "the guided turn ends inside the run, which waits again");
  run.pending();
  assert.equal(requests().at(-1)?.prompt, "BACKGROUND_GUIDED");
  assert.equal(
    readValidated(
      AdmissionSchema,
      path.join(runDir(id), "admissions", `${runDetails(guided).command ?? ""}.json`),
    ).state,
    "accepted",
  );
  assert.equal(fs.existsSync(path.join(runDir(id), "successor.json")), false);
}
/** The whole run, wake included, is one result: its text and usage end at the last entry. */
async function finishedBackgroundWork(
  /** @type {string} */ id,
  /** @type {RegExp} */ final,
  /** @type {string[]} */ earlier,
) {
  const done = runDetails(await settled(id));
  const output = done.output?.text ?? "";
  assert.equal(done.status, "completed");
  assert.match(output, final);
  assert.equal(done.waiting, undefined);
  assert.equal(fs.existsSync(path.join(runDir(id), "waiting.json")), false);
  assert.equal(notices().length, 1, "one completion for the run");
  assert.match(
    completionNotice(id),
    new RegExp(
      `^Agent run ${id}: completed\\. \\[\\d+ turns?, \\d+ compactions?, \\$\\d+\\.\\d{2}\\] \\n`,
    ),
  );
  assert.ok(completionNotice(id).includes(`\n${output}`));
  const published = childAssistants(id);
  assert.deepEqual(
    published.map((entry) => entry.text),
    [...earlier, output],
  );
  assert.equal(done.result?.terminalEntryId, published.at(-1)?.id);
  assert.deepEqual(
    done.result?.contributions?.map((entry) => entry.id),
    published.map((entry) => `${done.sessionId}:${entry.id ?? ""}`),
  );
}
/**
 * A child that ends its turn while its own job or background script is pending keeps one run
 * open: the parent gets one completion, with the text the child wrote after the wake.
 */
async function backgroundWork() {
  const model = "single-agent-fixture/literal-model";
  const prompt = phase === "background-script" ? "BACKGROUND_SCRIPT" : "BACKGROUND_JOB";
  const id = runDetails(await call("delegate", { prompt, model }, "background-launch")).id;
  const run = backgroundRun(id);
  const first = await run.waiting(0, "the idle child's run waits on its background work");
  run.pending();
  assert.equal(first.work.length, 1);
  const [item] = first.work;
  assert.ok(item !== undefined);
  assert.equal(requestFor(prompt).tools?.includes("background_command"), true);
  const inspectedLines = replyText(await run.inspect()).split("\n");
  const waitingStart = inspectedLines.findIndex((line) => line.startsWith("Waiting since "));
  assert.ok(
    waitingStart >= 4,
    `expected waiting header in inspect output:\n${inspectedLines.join("\n")}`,
  );
  assert.deepEqual(inspectedLines.slice(waitingStart, waitingStart + 2), [
    `Waiting since ${new Date(first.since).toISOString().slice(0, 19)}Z on the child's own background work; the run ends when it does, and stop cancels it:`,
    `  ${item.id}: ${JSON.stringify(item.description)}`,
  ]);
  if (phase === "background-stop") {
    await stopBackgroundWork(id, item.id);
    return;
  }
  const guided = phase === "background-guidance";
  if (guided) {
    await guideBackgroundWork(id, run, first.since);
  }
  fs.writeFileSync(path.join(root, "release-job"), "");
  await finishedBackgroundWork(
    id,
    phase === "background-script"
      ? /^CHILD_LITERAL_RESULT:Background run \S+ completed\.\n[^]*SCRIPT_DONE/
      : new RegExp(
          `^CHILD_LITERAL_RESULT:Background commands finished:\\n\\{"id":"${item.id}","status":"succeeded","exitCode":0,`,
        ),
    ["", "BACKGROUND_INTERIM", ...(guided ? ["CHILD_LITERAL_RESULT:BACKGROUND_GUIDED"] : [])],
  );
}
/** Stop cancels the child's job before it aborts the session; the run's result is `stopped`. */
async function stopBackgroundWork(/** @type {string} */ id, /** @type {string} */ job) {
  const launch = readValidated(LaunchSchema, path.join(runDir(id), "launch.json"));
  const directory = path.join(
    path.dirname(launch.sessionFile),
    "background-commands",
    launch.sessionId,
    job,
  );
  // Current forks keep the process state in control/; older forks put it next to job.json.
  const control = path.join(directory, "control");
  const file = path.join(fs.existsSync(control) ? control : directory, "state.json");
  await until(() => fs.existsSync(file), "native background job publishes process state");
  const state = () => readValidated(StatusSchema, file).status;
  assert.equal(state(), "running");
  const actor = readActorIdentity(runDir(id));
  const exited = () => {
    try {
      process.kill(actor.pid, 0);
      return false;
    } catch (error) {
      return hasErrorCode(error, "ESRCH");
    }
  };
  const result = path.join(runDir(id), "result.json");
  const started = performance.now();
  /** @type {Record<string, number>} */
  const elapsed = {};
  const observe = () => {
    for (const [name, seen] of [
      ["result", fs.existsSync(result)],
      ["jobCancelled", state() === "cancelled"],
      ["actorExit", exited()],
    ]) {
      if (seen === true && elapsed[String(name)] === undefined) {
        elapsed[String(name)] = Math.round(performance.now() - started);
      }
    }
    return Object.keys(elapsed).length === 3;
  };
  const watch = setInterval(observe, 5);
  try {
    const stop = await call("agent_runs", { action: "stop", id }, "background-stop");
    assert.equal(runDetails(stop).stopAcknowledged, false);
    const stopped = runDetails(await settled(id, "Stop publishes the stopped result"));
    assert.ok(stopped.result !== undefined, "the stopped run publishes a result");
    assert.equal(stopped.result.status, "stopped");
    assert.equal(stopped.waiting, undefined);
    assert.match(completionNotice(id), /: stopped\./);
    await until(observe, "Stop cancels the child's job and its actor exits");
  } finally {
    clearInterval(watch);
  }
  assert.equal(state(), "cancelled");
  assert.equal(fs.existsSync(path.join(root, "release-job")), false, "the job was never released");
  assert.equal(notices().length, 1);
  const exitFile = path.join(runDir(id), `exit-${actor.token}.json`);
  await until(() => fs.existsSync(exitFile), "the parent records the actor's exit");
  const exit = readValidated(ExitOutcomeSchema, exitFile);
  console.log(JSON.stringify({ stopElapsedMs: elapsed, actorExit: exit }));
}
let runId = seed?.runId;
try {
  if (phase.startsWith("startup-death")) {
    if (phase === "startup-death-managed") {
      await runsTool().execute("attach", { action: "list" });
      write(path.join(runDir(""), "attachment.json"), {
        ...ownIdentity(process.ppid),
        attached: true,
        generation: "launcher",
      });
    }
    const launched = await call(
      "delegate",
      { prompt: "STARTUP", model: "single-agent-fixture/literal-model" },
      "startup",
    );
    const directory = runDir(runDetails(launched).id);
    await until(() => fs.existsSync(path.join(root, "entered")), "native session_start entered");
    assert.equal(
      Number(fs.readFileSync(path.join(root, "entered"))),
      readActorIdentity(directory).pid,
    );
    fs.writeFileSync(path.join(root, "actor-directory"), directory);
    process.kill(process.pid, "SIGKILL");
  } else if (phase === "early-guidance") {
    const launched = await call(
      "delegate",
      { prompt: "ORIGINAL", model: "single-agent-fixture/literal-model" },
      "early",
    );
    const { id } = runDetails(launched);
    const dir = runDir(id);
    await until(() => fs.existsSync(path.join(root, "entered")), "native input preflight entered");
    const admission = (/** @type {string} */ command) =>
      path.join(dir, "admissions", `${command}.json`);
    assert.equal(readValidated(AdmissionSchema, admission(id)).state, "accepted");
    const steer = await call(
      "agent_runs",
      { action: "continue", id, prompt: "CORRECTION" },
      "steer",
    );
    const command = runDetails(steer).command;
    assert.ok(command !== undefined);
    // A stale stop proves the actor has scanned past the steer while input remains blocked.
    const launch = readValidated(LaunchSchema, path.join(dir, "launch.json"));
    const barrier = enqueue(path.dirname(dir), launch, {
      action: "stop",
      actorToken: "old-generation",
    });
    await until(
      () => fs.existsSync(admission(barrier)),
      "actor processed the preflight command batch",
    );
    assert.equal(fs.existsSync(admission(command)), false);
    fs.writeFileSync(path.join(root, "release-gate"), "");
    assert.equal(runDetails(await settled(launched)).result?.status, "completed");
    assert.equal(readValidated(AdmissionSchema, admission(command)).state, "accepted");
    assert.deepEqual(
      requests().map((r) => r.prompt),
      ["CORRECTION"],
    );
    assert.equal(JSON.stringify(firstRequest().context).split("CORRECTION").length, 2);
    assert.match(JSON.stringify(firstRequest().context), /ORIGINAL/);
  } else if (phase === "interrupted-notice") {
    const launched = await call(
      "delegate",
      { prompt: "HOLD:first", model: "single-agent-fixture/literal-model" },
      "crash",
    );
    const { id } = runDetails(launched);
    await until(() => requests().length === 1, "admitted native provider request");
    const dir = runDir(id);
    const actor = readActorIdentity(dir);
    process.kill(actor.pid, "SIGKILL");
    await until(
      () => fs.existsSync(path.join(dir, `exit-${actor.token}.json`)),
      "actor exit published",
    );
    const inspected = runDetails(await settled(launched));
    assert.equal(inspected.status, "interrupted");
    assert.equal(inspected.completed, false);
    assert.equal(inspected.nativeReceipt, notices()[0]?.id);
    assert.match(completionNotice(id), /: interrupted\./);
    await session.reload();
    await runsTool().execute("reconcile", { action: "inspect", id });
    const next = await call(
      "agent_runs",
      { action: "continue", id, prompt: "RESUME" },
      "resume-interrupted",
    );
    assert.equal(runDetails(await settled(next)).result?.status, "completed");
    assert.deepEqual(
      requests().map((r) => r.prompt),
      ["HOLD:first", "RESUME"],
    );
    assert.equal(notices().length, 2);
    assert.equal(fs.existsSync(path.join(dir, "result.json")), false);
    const { notifications } = await import("../../src/agent/notifications.ts");
    const inventory = notifications(
      { sessionManager: manager },
      path.dirname(dir),
      manager.getSessionId(),
    );
    assert.equal(inventory.awaitedRunIds.has(id), false);
    assert.equal(inventory.watchPaths.has(path.join(dir, "result.json")), false);
    assert.deepEqual(inventory.notices, []);
  } else if (phase === "sdk-profiles") {
    const otherDir = path.join(root, "other");
    fs.mkdirSync(otherDir);
    const marker = path.join(root, "profile.mjs");
    fs.writeFileSync(
      marker,
      `export default pi => pi.on("input", e => ({action:"transform", text:"OTHER:" + e.text}));`,
    );
    write(path.join(otherDir, "settings.json"), {
      extensions: [path.join(repo, "test/fixtures/single-agent-provider.mjs"), marker],
      defaultProjectTrust: "always",
    });
    const otherManager = sdk.SessionManager.create(cwd, path.join(root, "other-sessions"));
    const otherServices = await sdk.createAgentSessionServices({
      cwd,
      agentDir: otherDir,
      modelRuntime: models,
      settingsManager: settings,
      resourceLoaderOptions: { noExtensions: true, extensionFactories: [agents] },
    });
    const { session: other } = await sdk.createAgentSessionFromServices({
      services: otherServices,
      sessionManager: otherManager,
      model: faux.getModel(),
    });
    try {
      await other.bindExtensions({ mode: "print" });
      const fork =
        typeof Reflect.get(sdk.AgentSession.prototype, "getBackgroundWork") === "function";
      const second = other.agent.state.tools.find((tool) => tool.name === "delegate");
      assert.ok(second);
      const model = "single-agent-fixture/literal-model";
      const [firstRun, secondRun] = await Promise.all([
        delegateTool().execute("one", { prompt: "ONE", model }),
        second.execute("two", { prompt: "TWO", model }),
      ]);
      const expected = fork ? otherDir : agentDir;
      for (const [profile, parent, receipt] of /** @type {const} */ ([
        [agentDir, manager, firstRun],
        [expected, otherManager, secondRun],
      ])) {
        const directory = path.join(
          profile,
          "sessions/agent-runs",
          parent.getSessionId(),
          runDetails(receipt).id,
        );
        assert.equal(
          readValidated(LaunchSchema, path.join(directory, "launch.json")).agentDir,
          profile,
        );
        await until(() => fs.existsSync(path.join(directory, "result.json")), "profile result");
      }
      assert.deepEqual(
        requests()
          .map((r) => r.prompt)
          .sort((a, b) => String(a).localeCompare(String(b))),
        ["ONE", fork ? "OTHER:TWO" : "TWO"],
      );
      assert.equal(
        fs.existsSync(
          path.join(fork ? agentDir : otherDir, "sessions/agent-runs", otherManager.getSessionId()),
        ),
        false,
      );
    } finally {
      await other.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      other.dispose();
    }
  } else if (phase === "malformed-sibling") {
    const launched = await call(
      "delegate",
      { prompt: "HOLD:first", model: "single-agent-fixture/literal-model" },
      "healthy",
    );
    const { id } = runDetails(launched);
    await until(() => requests().length === 1, "healthy actor is live");
    const sibling = runDir("broken");
    const launch = readValidated(LaunchSchema, path.join(runDir(id), "launch.json"));
    write(path.join(sibling, "launch.json"), { ...launch, id: "broken", rootId: "broken" });
    fs.writeFileSync(path.join(sibling, "result.json"), "{");
    try {
      const inventory = await runsTool().execute("inventory", { action: "list" });
      assert.match(contentText(inventory), /broken unavailable/);
      assert.ok(contentText(inventory).includes(`${id} running`));
      const { reporting } = await import("../../src/agent/background-work.ts");
      if (reporting(session)) {
        const work = await session.getBackgroundWork();
        assert.ok(work.some((item) => item.id === id));
      }
      const stopped = await runsTool().execute("stop", { action: "stop", id });
      assert.ok(runDetails(stopped).stopRequest !== undefined);
      assert.equal(runDetails(await settled(id)).status, "stopped");
    } finally {
      fs.rmSync(sibling, { recursive: true, force: true });
    }
  } else if (phase === "inspect-siblings") {
    const launch = async (/** @type {string} */ prompt) =>
      runDetails(
        await settled(
          await call("delegate", { prompt, model: "single-agent-fixture/literal-model" }, prompt),
        ),
      ).id;
    const ids = [await launch("FAIL_LITERAL"), await launch("HEALTHY")];
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    const scripted = await call(
      "codemode",
      {
        code: `const reports = await Promise.all(${JSON.stringify(ids)}.map(id => tools.agent_runs({action:"inspect",id}))); return reports.map(r=>r.split("\\n")[0]);`,
      },
      "inspect-together",
    );
    const output = scripted.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    assert.equal(scripted.isError, false, output);
    assert.match(output, /: failed;[\s\S]*: completed;/);
  } else if (phase.startsWith("launch-preparation-")) {
    const faultFile = path.join(root, "preparation-fault.json");
    if (phase !== "launch-preparation-reopen") {
      const receipt = await call(
        "delegate",
        { prompt: "HOLD:first", model: "single-agent-fixture/literal-model" },
        "preparation-valid-launch",
      );
      assert.equal(receipt.isError, false, JSON.stringify(receipt));
      runId = runDetails(receipt).id;
      await until(
        () => requests().some((request) => request.prompt === "HOLD:first"),
        "valid child reaches the actual native provider before preparation fails",
      );
      fs.writeFileSync(
        seedFile,
        JSON.stringify({
          runId,
          sessionId: manager.getSessionId(),
          sessionFile: manager.getSessionFile(),
          childPid: requestFor("HOLD:first").pid,
        }),
      );
      const writeFile = fs.writeFileSync;
      const base = path.dirname(runDir(currentRunId()));
      let faults = 0;
      fs.writeFileSync = (file, body, options) => {
        if (
          typeof file === "string" &&
          typeof body === "string" &&
          file.startsWith(base + path.sep) &&
          file.endsWith(".jsonl") &&
          typeof options === "object" &&
          options !== null &&
          options.flag === "wx" &&
          faults === 0
        ) {
          faults++;
          const header = parseValidated(SessionHeaderSchema, body.split("\n")[0] ?? "");
          assert.equal(header.type, "session");
          assert.equal(header.cwd, cwd);
          assert.notEqual(header.id, manager.getSessionId());
          // Fail the real prepared native session write after partial filesystem progress.
          const retained = phase === "launch-preparation-fork-failure" ? body : body.slice(0, 17);
          writeFile(file, retained, options);
          writeFile(faultFile, JSON.stringify({ file, retained }));
          if (phase === "launch-preparation-crash") {
            process.kill(process.pid, "SIGKILL");
          }
          throw Object.assign(new Error("CONTROLLED_NATIVE_PREPARATION_EIO"), { code: "EIO" });
        }
        writeFile(file, body, options);
      };
      syncBuiltinESMExports();
      try {
        const failed = await call(
          "delegate",
          {
            prompt: "PREPARATION_MUST_NOT_LAUNCH",
            model: "single-agent-fixture/literal-model",
            context: phase === "launch-preparation-fork-failure" ? "fork" : "fresh",
          },
          "preparation-failed-launch",
        );
        assert.equal(failed.isError, true, JSON.stringify(failed));
        assert.match(JSON.stringify(failed.content), /CONTROLLED_NATIVE_PREPARATION_EIO/);
        assert.equal(faults, 1, "fault reached the actual native session write");
      } finally {
        fs.writeFileSync = writeFile;
        syncBuiltinESMExports();
      }
    }
    const failedDirectory = path.dirname(readValidated(FaultSchema, faultFile).file);
    assert.equal(fs.existsSync(failedDirectory), true, "unpublished native journals are retained");
    assert.equal(fs.existsSync(path.join(failedDirectory, "launch.json")), false);
    assert.equal(fs.existsSync(path.join(failedDirectory, "commands")), false);
    assert.equal(fs.existsSync(path.join(failedDirectory, "actor.lock")), false);
    assert.equal(
      fs.readFileSync(readValidated(FaultSchema, faultFile).file, "utf8"),
      readValidated(FaultSchema, faultFile).retained,
      "preparation errors retain exact native filesystem evidence, including torn writes",
    );
    if (phase === "launch-preparation-fork-failure") {
      const journal = readValidated(FaultSchema, faultFile)
        .retained.trim()
        .split("\n")
        .map((text) => parseValidated(JournalEntrySchema, text));
      assert.equal(journal[0]?.parentSession, manager.getSessionFile() ?? "");
      assert.equal(
        journal[0].cacheSessionId,
        manager.getSessionId(),
        "the fork sends providers the session id its copied conversation was cached under",
      );
      assert.ok(journal.length > 1, "the unpublished fork includes inherited native entries");
      assert.ok(
        journal.some(
          (entry) =>
            entry.type === "message" &&
            entry.message !== undefined &&
            entry.message.role === "toolResult",
        ),
        "the retained native branch includes prior tool evidence",
      );
    }
    await session.waitForIdle();
    const listed = await call("agent_runs", { action: "list" }, "preparation-list-valid");
    assert.equal(listed.isError, false, JSON.stringify(listed));
    assert.deepEqual(
      runsDetails(listed).runs.map((run) => run.id),
      [runId],
    );
    faux.setResponses([fauxAssistantMessage("PREPARATION_COMPLETION_PROCESSED")]);
    fs.writeFileSync(path.join(root, "release-first"), "release");
    await until(
      () =>
        notices().some(
          (notice) => isCompletionIdentity(notice.details) && notice.details.id === runId,
        ),
      "valid native completion still reaches the journal despite failed preparation",
    );
    await session.waitForIdle();
    assert.equal(notices().length, 1);
    assert.match(
      noticeContent(),
      phase === "launch-preparation-reopen" ? /: stopped\./ : /CHILD_LITERAL_RESULT:HOLD:first/,
    );
    const completed = await call("agent_runs", { action: "list" }, "preparation-list-completed");
    assert.equal(completed.isError, false, JSON.stringify(completed));
    assert.equal(runsDetails(completed).runs[0]?.completed, true);
    const sibling = await settled(
      await call(
        "delegate",
        {
          prompt: "PREPARATION_RECOVERY_LITERAL",
          model: "single-agent-fixture/literal-model",
        },
        "preparation-recovery-launch",
      ),
    );
    assert.equal(sibling.isError, false, JSON.stringify(sibling));
    assert.equal(
      runDetails(sibling).output?.text ?? "",
      "CHILD_LITERAL_RESULT:PREPARATION_RECOVERY_LITERAL",
    );
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["HOLD:first", "PREPARATION_RECOVERY_LITERAL"],
      "actual provider completion establishes that the failed launch dispatched no child",
    );
    const starts = nativeStarts();
    assert.deepEqual(
      starts.map((start) => start.sessionId).sort(),
      [runsDetails(completed).runs[0]?.sessionId, runDetails(sibling).sessionId].sort((a, b) =>
        String(a).localeCompare(String(b)),
      ),
      "only the admitted valid run and recovery sibling initialized native actors",
    );
    const launchFile = path.join(runDir(currentRunId()), "launch.json");
    const originalLaunch = fs.readFileSync(launchFile);
    try {
      fs.writeFileSync(launchFile, "{}");
      const corrupted = await call("agent_runs", { action: "list" }, "preparation-invalid-launch");
      assert.equal(corrupted.isError, false);
      assert.ok(contentText(corrupted).includes(`${currentRunId()} unavailable`));
    } finally {
      fs.writeFileSync(launchFile, originalLaunch);
    }
  } else if (phase === "command-polling") {
    const first = await settled(
      await call(
        "delegate",
        { prompt: "POLL_LITERAL", model: "single-agent-fixture/literal-model" },
        "polling-launch",
      ),
    );
    const id = runDetails(first).id;
    assert.equal(runDetails(first).output?.text ?? "", "CHILD_LITERAL_RESULT:POLL_LITERAL");
    const directory = runDir(id);
    const base = path.dirname(directory);
    const launch = readValidated(LaunchSchema, path.join(directory, "launch.json"));
    const ids = Array.from({ length: 8 }, () =>
      enqueue(base, launch, { action: "steer", prompt: "x".repeat(4096) }),
    );
    const receipts = ids.map((command) => path.join(directory, "admissions", `${command}.json`));
    await until(
      () => receipts.every((file) => fs.existsSync(file)),
      "all eight native stale admissions published",
    );
    assert.ok(receipts.every((file) => readValidated(AdmissionSchema, file).state === "stale"));
    const frozen = receipts.map((file) => fs.readFileSync(file));
    const polls = () => commandPolls();
    const pid = firstRequest().pid;
    const ticks = () => actorTicks().filter((tick) => tick.pid === pid).length;
    const actorScans = () => polls().filter((poll) => poll.pid === pid).length;
    const readdir = mock.method(fs, "readdirSync");
    const ownerScans = () =>
      readdir.mock.calls.filter((record) => record.arguments[0] === base).length;
    syncBuiltinESMExports();
    // Idle reconciliation is change-driven: the actor keeps only its liveness tick.
    const settledTick = ticks();
    await until(() => ticks() > settledTick, "real actor liveness tick after admissions");
    const idle = { ticks: ticks(), actor: actorScans(), owner: ownerScans() };
    await until(() => ticks() >= idle.ticks + 3, "three more real actor liveness ticks");
    const pidTicks = actorTicks().filter((tick) => tick.pid === pid);
    assert.ok(pidTicks.length > 0, "the actor's command recovery tick is still running");
    assert.ok(
      pidTicks.every((tick) => tick.parentBirthReads === 0),
      "the actor does not launch ps for the owner of its live pipe",
    );
    const idleScans = {
      actorCommandScans: actorScans() - idle.actor,
      parentCompletionScans: ownerScans() - idle.owner,
    };
    readdir.mock.restore();
    syncBuiltinESMExports();
    console.log("idle reconciliation scans:", JSON.stringify(idleScans));
    assert.deepEqual(idleScans, { actorCommandScans: 0, parentCompletionScans: 0 });
    // Each new durable command must wake at least one real actor scan before its admission.
    const rescan = async (/** @type {number} */ count) => {
      for (let index = 0; index < count; index++) {
        const probe = enqueue(base, launch, { action: "steer", prompt: "PROBE" });
        await until(
          () => fs.existsSync(path.join(directory, "admissions", `${probe}.json`)),
          "a new command wakes a real actor scan",
        );
      }
    };
    const start = polls().length;
    await rescan(2);
    const measured = polls()
      .slice(start)
      .flatMap((poll) => poll.reads)
      .filter((read) => ids.some((command) => read.file === `${command}.json`));
    const counters = measured.reduce(
      (/** @type {{ opens: number, bytes: number }} */ sum, read) => ({
        opens: sum.opens + (read.opens ?? 0),
        bytes: sum.bytes + (read.bytes ?? 0),
      }),
      { opens: 0, bytes: 0 },
    );
    console.log("post-admission command I/O:", JSON.stringify(counters));
    assert.deepEqual(counters, { opens: 0, bytes: 0 });
    receipts.forEach((file, index) => assert.deepEqual(fs.readFileSync(file), frozen[index]));
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["POLL_LITERAL"],
    );
    assert.equal(
      fs.readFileSync(path.join(directory, "output.txt"), "utf8"),
      "CHILD_LITERAL_RESULT:POLL_LITERAL",
    );
    // Same-actor receipt loss must resume validation without reapplying a started command.
    const changed = path.join(directory, "commands", `${ids[0] ?? ""}.json`);
    /**
     * @param {number} from
     * @param {string} file
     * @param {number} [reader]
     */
    const fileReads = (from, file, reader) =>
      polls()
        .slice(from)
        .filter((poll) => reader === undefined || poll.pid === reader)
        .flatMap((poll) => poll.reads)
        .filter((read) => read.file === path.basename(file));
    let from = polls().length;
    const [receiptFile] = receipts;
    assert.ok(receiptFile !== undefined, "expected the first admission receipt");
    fs.unlinkSync(receiptFile);
    await rescan(2);
    assert.ok(fileReads(from, changed).length >= 2, "missing receipt resumes body reads");
    assert.equal(fs.existsSync(receiptFile), false, "started set still suppresses readmission");
    fs.writeFileSync(receiptFile, frozen[0] ?? "");
    // A scan that read the receipt-less body may not have published yet; admitting a later
    // probe proves it finished, so it cannot pass for the first mutation's revalidation.
    await rescan(1);
    const mutate = async (/** @type {() => unknown} */ change) => {
      process.kill(pid, "SIGSTOP");
      await until(
        () =>
          spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" })
            .stdout.trim()
            .startsWith("T"),
        "native process is actually stopped before in-place mutation",
      );
      from = polls().length;
      try {
        change();
      } finally {
        process.kill(pid, "SIGCONT");
      }
      await until(
        () => fileReads(from, changed).some((read) => (read.bytes ?? 0) > 0),
        "changed admitted body is revalidated",
      );
      const next = polls().length;
      await rescan(2);
      assert.deepEqual(
        fileReads(next, changed),
        [],
        "revalidated admitted body becomes skippable again",
      );
    };
    const original = readValidated(AdmissionSchema, changed);
    const fixedTime = 1_700_000_000;
    await mutate(() => {
      write(changed, { ...original, prompt: "y".repeat(4096) });
      fs.utimesSync(changed, fixedTime, fixedTime);
    });
    await mutate(() => {
      const stat = fs.statSync(changed, { bigint: true });
      fs.writeFileSync(changed, JSON.stringify({ ...original, prompt: "z".repeat(4096) }) + "\n");
      fs.utimesSync(changed, fixedTime, fixedTime);
      const after = fs.statSync(changed, { bigint: true });
      assert.equal(after.ino, stat.ino, "in-place edit retains inode");
      assert.equal(after.size, stat.size);
      assert.equal(after.mtimeNs, stat.mtimeNs, "cached nanosecond mtime is exactly restored");
      assert.notEqual(after.ctimeNs, stat.ctimeNs, "ctime alone invalidates this edit");
    });
    await mutate(() => write(changed, { ...original, prompt: "short" }));
    await mutate(() => write(changed, { ...original, prompt: "long".repeat(4096) }));
    // A filename is not command identity: a changed body ID requires its own admission.
    const firstId = ids[0];
    assert.ok(firstId !== undefined, "expected an enqueued command id");
    const replacementId = (firstId[0] === "a" ? "b" : "a") + firstId.slice(1);
    assert.notEqual(replacementId, firstId);
    await mutate(() => write(changed, { ...original, id: replacementId }));
    assert.equal(
      readValidated(AdmissionSchema, path.join(directory, "admissions", `${replacementId}.json`))
        .state,
      "stale",
    );

    // Real actor replacement starts with no validation metadata. A lost steer receipt is
    // readmitted stale; the unadmitted predecessor run stays suppressed by its successor.
    const actor = readActorIdentity(directory);
    process.kill(pid, "SIGKILL");
    await until(
      () => fs.existsSync(path.join(directory, `exit-${actor.token}.json`)),
      "native launcher witnesses actor death",
    );
    fs.unlinkSync(receipts[1] ?? "");
    fs.unlinkSync(path.join(directory, "admissions", `${id}.json`));
    from = polls().length;
    const cold = await settled(
      await call(
        "agent_runs",
        { action: "continue", id, prompt: "POLL_COLD_LITERAL" },
        "polling-cold",
      ),
    );
    assert.equal(runDetails(cold).output?.text ?? "", "CHILD_LITERAL_RESULT:POLL_COLD_LITERAL");
    const coldPid = lastRequest().pid;
    assert.notEqual(coldPid, pid);
    await until(
      () =>
        ids.every(
          (command) =>
            fileReads(from, path.join(directory, "commands", `${command}.json`), coldPid).length >
            0,
        ),
      "cold actor validates every retained body before skipping",
    );
    assert.equal(readValidated(AdmissionSchema, receipts[1] ?? "").state, "stale");
    assert.equal(
      fs.existsSync(path.join(directory, "admissions", `${id}.json`)),
      false,
      "successor suppresses predecessor without inventing admission",
    );
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["POLL_LITERAL", "POLL_COLD_LITERAL"],
    );
    assert.equal(
      fs.readFileSync(path.join(directory, "output.txt"), "utf8"),
      "CHILD_LITERAL_RESULT:POLL_LITERAL",
    );
    // Even a retained admitted file must still fail validation when its body changes.
    const coldActor = readActorIdentity(directory);
    write(changed, { ...original, action: "invalid-action" });
    await until(
      () => fs.existsSync(path.join(directory, `exit-${coldActor.token}.json`)),
      "schema-invalid admitted replacement fails the real actor",
    );
    assert.equal(
      readValidated(ExitSchema, path.join(directory, `exit-${coldActor.token}.json`)).code,
      1,
    );
  } else if (phase === "dropped-hints") {
    const first = await settled(
      await call(
        "delegate",
        { prompt: "DROPPED_HINT_LITERAL", model: "single-agent-fixture/literal-model" },
        "dropped-launch",
      ),
      "a completion whose change notification was lost still reaches the idle parent",
    );
    assert.equal(runDetails(first).output?.text ?? "", "CHILD_LITERAL_RESULT:DROPPED_HINT_LITERAL");
    const next = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: runDetails(first).id, prompt: "DROPPED_CONTINUE_LITERAL" },
        "dropped-continue",
      ),
      "the live actor admits a command whose change notification was lost",
    );
    assert.equal(
      runDetails(next).output?.text ?? "",
      "CHILD_LITERAL_RESULT:DROPPED_CONTINUE_LITERAL",
    );
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["DROPPED_HINT_LITERAL", "DROPPED_CONTINUE_LITERAL"],
    );
    assert.equal(new Set(requests().map((request) => request.pid)).size, 1, "same live actor");
    assert.ok(lostHints.watches > 0, "the parent actually armed watches that lost hints");
    assert.ok(
      fs.readFileSync(path.join(root, "lost-hint-watches.jsonl"), "utf8").length > 0,
      "the actor actually armed a watch that lost hints",
    );
  } else if (phase === "inventory") {
    // A real running child, older than every saved run below.
    const held = await call(
      "delegate",
      {
        prompt: "HOLD:inventory",
        name: "held inventory",
        model: "single-agent-fixture/literal-model",
      },
      "inventory-running-launch",
    );
    assert.equal(held.isError, false, JSON.stringify(held));
    const heldId = runDetails(held).id;
    await until(
      () => requests().some((request) => request.prompt === "HOLD:inventory"),
      "the held child reaches the actual native provider",
    );
    const later = Date.now() + 60_000;
    for (let index = 0; index < 51; index++) {
      const id = `inventory-${index}`;
      fs.mkdirSync(runDir(id), { recursive: true });
      const launch = {
        version: 1,
        id,
        rootId: index < 50 ? "inventory-0" : id,
        ...(index > 0 && index < 50 ? { predecessor: `inventory-${index - 1}` } : {}),
        owner: manager.getSessionId(),
        cwd,
        agentDir,
        sdk: sdkRoot,
        entry: path.join(repo, "dist/index.js"),
        sessionFile: path.join(runDir(index < 50 ? "inventory-0" : id), "native.jsonl"),
        sessionId: index < 50 ? "native-inventory-0" : `native-${id}`,
        prompt: "SAVED_INVENTORY",
        context: "fresh",
        provider: "single-agent-fixture",
        model: "literal-model",
        thinking: "high",
        trusted: true,
        createdAt: later + index,
      };
      fs.writeFileSync(path.join(runDir(id), "launch.json"), JSON.stringify(launch));
      if (index > 0 && index < 50) {
        fs.writeFileSync(
          path.join(runDir(`inventory-${index - 1}`), "successor.json"),
          JSON.stringify({ id }),
        );
      }
      fs.writeFileSync(
        path.join(runDir(id), "result.json"),
        JSON.stringify({
          id,
          owner: manager.getSessionId(),
          status: "completed",
          endedAt: index * 1000,
          contributions: [],
        }),
      );
      fs.writeFileSync(
        path.join(runDir(id), "output.txt"),
        `INVENTORY_OUTPUT_${index}:` + "x".repeat(32768),
      );
      manager.appendCustomMessageEntry("agent-completion", "already collected", false, {
        id,
        owner: manager.getSessionId(),
        completed: true,
      });
    }
    const commands = path.join(runDir("inventory-0"), "commands");
    const admissions = path.join(runDir("inventory-0"), "admissions");
    fs.mkdirSync(commands);
    fs.mkdirSync(admissions);
    /** @type {Map<string, { id: string, runId: string, action: string, state: string, at: number }[]>} */
    const expectedGuidance = new Map();
    for (let index = 0; index < 100; index++) {
      const id = `guidance-${index}`,
        guidanceRunId = `inventory-${Math.floor(index / 2)}`;
      const state = ["pending", "accepted", "stale"][index % 3] ?? "";
      fs.writeFileSync(
        path.join(commands, `${id}.json`),
        JSON.stringify({
          // Metadata must still be found after a large, discarded prompt.
          prompt: "GUIDANCE_PROMPT_MUST_NOT_APPEAR:" + "x".repeat(256 * 1024),
          id,
          runId: guidanceRunId,
          action: "steer",
          createdAt: index,
        }),
      );
      if (state !== "pending") {
        fs.writeFileSync(
          path.join(admissions, `${id}.json`),
          JSON.stringify({ id, runId: guidanceRunId, action: "steer", state, at: index }),
        );
      }
      const guidance = expectedGuidance.get(guidanceRunId) ?? [];
      guidance.unshift({ id, runId: guidanceRunId, action: "steer", state, at: index });
      expectedGuidance.set(guidanceRunId, guidance);
    }
    const original = {
      open: fs.openSync,
      read: fs.readSync,
      close: fs.closeSync,
    };
    const readdir = mock.method(fs, "readdirSync");
    const commandDescriptors = new Set();
    const io = { scans: 0, opens: 0, reads: 0, bytes: 0, maxReadBytes: 0 };
    fs.openSync = (file, ...args) => {
      const fd = original.open(file, ...args);
      if (typeof file === "string" && path.dirname(file) === commands) {
        commandDescriptors.add(fd);
        io.opens++;
      }
      return fd;
    };
    fs.readSync = (
      fd,
      /** @type {[buffer: NodeJS.ArrayBufferView, offset: number, length: number, position: import("node:fs").ReadPosition | null] | [buffer: NodeJS.ArrayBufferView, options?: import("node:fs").ReadOptions | undefined]} */ ...args
    ) => {
      // Arity selects the declared native overload without changing any forwarded arguments.
      const bytes = args.length === 4 ? original.read(fd, ...args) : original.read(fd, ...args);
      if (commandDescriptors.has(fd)) {
        io.reads++;
        io.bytes += bytes;
        io.maxReadBytes = Math.max(io.maxReadBytes, bytes);
      }
      return bytes;
    };
    fs.closeSync = (fd) => {
      commandDescriptors.delete(fd);
      original.close(fd);
    };
    syncBuiltinESMExports();
    let inventory;
    try {
      inventory = await call("agent_runs", { action: "list" }, "bounded-inventory");
    } finally {
      Object.assign(fs, {
        openSync: original.open,
        readSync: original.read,
        closeSync: original.close,
      });
      readdir.mock.restore();
      syncBuiltinESMExports();
    }
    io.scans = readdir.mock.calls.filter((record) => record.arguments[0] === commands).length;
    console.log("inventory command I/O:", JSON.stringify(io));
    const text = inventory.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    assert.equal(io.scans, 1, "one shared conversation scan, not one per continuation");
    assert.equal(io.opens, 100, "each guidance record is opened once for the entire page");
    assert.ok(io.reads <= 600, `bounded command read calls: ${io.reads}`);
    assert.ok(io.maxReadBytes <= 64 * 1024, `bounded individual reads: ${io.maxReadBytes}`);
    assert.ok(io.bytes >= 100 * 256 * 1024, "the actual large command spool was read");
    assert.ok(io.bytes < 100 * (256 * 1024 + 1024), `command bytes read: ${io.bytes}`);
    // Running first, then newest first: the held child precedes 51 newer settled runs.
    const settledRow = (/** @type {number} */ index) =>
      `inventory-${index} completed 1970-01-01T00:00:${String(index).padStart(2, "0")}Z single-agent-fixture/literal-model (unnamed)`;
    const columns =
      "running first, then newest first. Columns: id, status, end time (UTC), model, name.";
    const inspectHint = "Every field of one run: agent_runs inspect id=<id>.";
    assert.equal(
      text,
      [
        `Agent runs 1-50 of 52: ${columns}`,
        `Next page: agent_runs list offset=50. ${inspectHint}`,
        `${heldId} running - single-agent-fixture/literal-model "held inventory" [0 turns, 0 compactions, $0.00]`,
        ...Array.from({ length: 49 }, (_, position) => settledRow(50 - position)),
      ].join("\n"),
      "the model reads one line per run",
    );
    const firstPageIds = [
      heldId,
      ...Array.from({ length: 49 }, (_, position) => `inventory-${50 - position}`),
    ];
    const firstPageGuidance = firstPageIds.map((id) => expectedGuidance.get(id) ?? []);
    const page = runsDetails(inventory);
    assert.equal(page.total, 52);
    assert.equal(page.nextOffset, 50);
    assert.deepEqual(
      page.runs.map((run) => run.id),
      firstPageIds,
    );
    assert.equal(
      page.runs.every((run) => !("output" in run)),
      true,
      "list never embeds output pages",
    );
    assert.deepEqual(
      page.runs.map((run) => run.guidance),
      firstPageGuidance,
      "list details preserve pending, accepted and stale guidance for each run",
    );
    // A script still receives the complete JSON inventory, not the model's lines.
    session.setActiveToolsByName([...session.getActiveToolNames(), "codemode"]);
    const scripted = await call(
      "codemode",
      {
        code: [
          'const raw = await tools.agent_runs({ action: "list" });',
          "const page = JSON.parse(raw);",
          "return {",
          "  type: typeof raw,",
          "  bytes: raw.length,",
          "  total: page.total,",
          "  offset: page.offset,",
          "  nextOffset: page.nextOffset,",
          "  ids: page.runs.map((run) => run.id),",
          "  guidance: page.runs.map((run) => run.guidance),",
          "  fields: Object.keys(page.runs[1]).sort(),",
          "  running: page.runs[0],",
          '  hasOutput: raw.includes("INVENTORY_OUTPUT_"),',
          '  hasPrompt: raw.includes("GUIDANCE_PROMPT_MUST_NOT_APPEAR:"),',
          "};",
        ].join("\n"),
      },
      "inventory-script",
    );
    assert.equal(scripted.isError, false, JSON.stringify(scripted));
    const scriptText = scripted.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    const script = parseValidated(
      ScriptInventorySchema,
      scriptText.slice(scriptText.indexOf("Output:\n") + "Output:\n".length),
    );
    assert.ok(script.bytes < 100 * 1024, `metadata inventory was ${script.bytes} bytes`);
    assert.deepEqual(
      { ...script, running: undefined, bytes: undefined },
      {
        type: "string",
        bytes: undefined,
        total: 52,
        offset: 0,
        nextOffset: 50,
        ids: firstPageIds,
        guidance: firstPageGuidance,
        // inventory-50 has no predecessor, name or wake failure.
        fields: [
          "admission",
          "completed",
          "context",
          "cwd",
          "guidance",
          "id",
          "model",
          "nativeReceipt",
          "outputFile",
          "owner",
          "process",
          "result",
          "rootId",
          "sessionFile",
          "sessionId",
          "status",
          "thinking",
        ],
        running: undefined,
        hasOutput: false,
        hasPrompt: false,
      },
      "a script that parses the list keeps every summary field",
    );
    assert.deepEqual(
      {
        id: script.running.id,
        name: script.running.name,
        status: script.running.status,
        completed: script.running.completed,
        live: script.running.process.live,
      },
      { id: heldId, name: "held inventory", status: "running", completed: false, live: true },
    );
    const last = await call("agent_runs", { action: "list", offset: 50 }, "inventory-next-page");
    assert.equal(
      last.content.map((block) => (block.type === "text" ? block.text : "")).join("\n"),
      [`Agent runs 51-52 of 52: ${columns}`, inspectHint, settledRow(1), settledRow(0)].join("\n"),
    );
    assert.deepEqual(
      runsDetails(last).runs.map((run) => run.id),
      ["inventory-1", "inventory-0"],
    );
    assert.equal(runsDetails(last).nextOffset, undefined);
    const inspected = await call(
      "agent_runs",
      { action: "inspect", id: "inventory-0", length: 32 },
      "inventory-explicit-inspect",
    );
    assert.equal(runDetails(inspected).output?.text ?? "", "INVENTORY_OUTPUT_0:" + "x".repeat(13));
    assert.equal(runDetails(inspected).output?.nextOffset, 32);
    const inspectedText = inspected.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    for (const guidance of expectedGuidance.get("inventory-0") ?? []) {
      assert.ok(inspectedText.includes(`${guidance.id}: ${guidance.state}`));
    }
    // Inspection states every field that the list no longer prints.
    for (const line of [
      "Agent run inventory-0: completed; admission pending; process not observed live.",
      "Name (unnamed); model single-agent-fixture/literal-model; thinking high; context fresh; ended 1970-01-01T00:00:00Z.",
      `Cwd: ${cwd}`,
      `Owner ${manager.getSessionId()}; root run inventory-0; predecessor none; native session native-inventory-0.`,
      `Native journal: ${path.join(runDir("inventory-0"), "native.jsonl")}`,
      `Output file: ${path.join(runDir("inventory-0"), "output.txt")}`,
    ]) {
      assert.ok(inspectedText.split("\n").includes(line), `inspection states: ${line}`);
    }
    faux.setResponses([fauxAssistantMessage("INVENTORY_COMPLETION_PROCESSED")]);
    fs.writeFileSync(path.join(root, "release-inventory"), "release");
    await settled(held);
  } else if (
    phase === "model-selection" ||
    phase === "thinking-selection" ||
    phase === "thinking-clamping"
  ) {
    const nativeSuffix = typeof sdk.resolveModelReference === "function";
    // Each phase keeps at most six native launches within the existing 35s fixture budget.
    const selections = {
      "model-selection": [
        ["literal-model", "literal-model", "high"],
        ["literal-model:high", "literal-model:high", "high"],
        ["literal-model:exacto", "literal-model:exacto", "high"],
        ...(nativeSuffix
          ? [
              ["literal-model:low", "literal-model", "low"],
              ["literal-model:off", "literal-model", "off"],
              ["nested/model:medium", "nested/model", "medium"],
            ]
          : []),
      ],
      "thinking-selection": [
        ["literal-model", "literal-model", "low", "low"],
        ["literal-model", "literal-model", "minimal", "minimal"],
        ["literal-model", "literal-model", "medium", "medium"],
        ["literal-model", "literal-model", "high", "high"],
        ["literal-model:high", "literal-model:high", "low", "low"],
        ["literal-model:exacto", "literal-model:exacto", "off", "off"],
      ],
      "thinking-clamping": [
        ["literal-model", "literal-model", "xhigh", "xhigh", "high"],
        ["literal-model", "literal-model", "max", "max", "high"],
        ...(nativeSuffix
          ? [
              ["literal-model:medium", "literal-model", "medium", "medium"],
              ["LITERAL-MODEL", "literal-model", "low", "low"],
            ]
          : []),
      ],
    }[phase];
    for (const [reference, model, thinking, override, effective = thinking] of selections) {
      const prompt = `MODEL_SELECTION:${reference ?? ""}:${override ?? "inherited"}`;
      const selected = `single-agent-fixture/${reference ?? ""}`;
      const launched = await call(
        "delegate",
        { prompt, model: selected, ...(override !== undefined ? { thinking: override } : {}) },
        prompt,
      );
      const receipt = await settled(launched);
      assert.equal(receipt.isError, false, JSON.stringify(receipt));
      assert.equal(runDetails(receipt).model, `single-agent-fixture/${model ?? ""}`);
      assert.equal(runDetails(receipt).thinking, thinking);
      const request = requestFor(prompt);
      assert.equal(request.model, model);
      assert.equal(request.thinking ?? "off", effective);
      assert.equal(request.nativeThinking, effective, "native session applies or clamps effort");
      const launch = readValidated(
        LaunchSchema,
        path.join(runDir(runDetails(receipt).id), "launch.json"),
      );
      assert.equal(launch.model, model);
      assert.equal(launch.thinking, thinking);
    }
    const base = path.join(agentDir, "sessions/agent-runs", manager.getSessionId());
    const before = fs.readdirSync(base).sort();
    const requestCount = requests().length;
    /** @type {{ model: string, thinking?: string | boolean | number, error: RegExp }[]} */
    const rejections = [
      ...[
        "single-agent-fixture/literal",
        "missing-provider/literal-model",
        "single-agent-fixture/literal-model:invalid",
        ...(!nativeSuffix ? ["single-agent-fixture/literal-model:low"] : []),
      ].map((model) => ({ model, error: /Model .*unavailable/ })),
      ...["invalid", "HIGH", "", false, 7].map((thinking) => ({
        model: "single-agent-fixture/literal-model",
        thinking,
        error: /thinking:/,
      })),
      ...(nativeSuffix
        ? [
            {
              model: "single-agent-fixture/literal-model:low",
              thinking: "high",
              error: /thinking conflicts/,
            },
          ]
        : []),
    ];
    for (const { error, ...input } of rejections) {
      const rejected = await call(
        "delegate",
        { prompt: "REJECTED_SELECTION", ...input },
        `rejected-${input.model}-${JSON.stringify(input.thinking)}`,
      );
      assert.equal(rejected.isError, true, JSON.stringify(rejected));
      assert.match(JSON.stringify(rejected.content), error);
      if (!nativeSuffix && input.thinking === undefined) {
        assert.match(
          JSON.stringify(rejected.content),
          /If you intended a thinking suffix, update Pi/,
        );
      }
      assert.deepEqual(fs.readdirSync(base).sort(), before, "no failed launch is allocated");
      assert.equal(requests().length, requestCount, "no alternate model receives a request");
    }
    assert.equal(session.model?.id, "parent-model");
    assert.equal(session.thinkingLevel, "high");
  } else if (phase === "thinking") {
    const model = session.model;
    assert.ok(model !== undefined);
    const fresh = await settled(
      await call("delegate", { prompt: "THINKING:fresh", thinking: "low" }, "thinking-fresh"),
    );
    assert.equal(fresh.isError, false, JSON.stringify(fresh));
    assert.equal(requestFor("THINKING:fresh").nativeThinking, "low");
    assert.equal(session.model, model);
    assert.equal(session.thinkingLevel, "high", "fresh launch never changes parent effort");
    const inherited = await settled(
      await call("delegate", { prompt: "THINKING:inherited" }, "thinking-inherited"),
    );
    assert.equal(inherited.isError, false, JSON.stringify(inherited));
    assert.equal(requestFor("THINKING:inherited").nativeThinking, "high");
    const live = await call(
      "delegate",
      { prompt: "HOLD:first", thinking: "off", context: "fork" },
      "thinking-live",
    );
    assert.equal(live.isError, false, JSON.stringify(live));
    await until(
      () => requests().some((request) => request.prompt === "HOLD:first"),
      "native child starts with thinking off",
    );
    assert.equal(requestFor("HOLD:first").nativeThinking, "off");
    assert.equal(session.model, model);
    assert.equal(session.thinkingLevel, "high", "fork launch never changes parent effort");
    session.setThinkingLevel("medium");
    const guidance = await call(
      "agent_runs",
      { action: "continue", id: runDetails(live).id, prompt: "THINKING:guidance" },
      "thinking-guidance",
    );
    assert.equal(runDetails(guidance).receipt, "guidance");
    const admission = path.join(
      runDir(runDetails(live).id),
      "admissions",
      `${runDetails(guidance).command ?? ""}.json`,
    );
    await until(() => fs.existsSync(admission), "native actor admits guidance before release");
    assert.equal(readValidated(AdmissionSchema, admission).state, "accepted");
    fs.writeFileSync(path.join(root, "release-first"), "release");
    await settled(live);
    assert.equal(requestFor("THINKING:guidance").nativeThinking, "off");
    assert.equal(session.thinkingLevel, "medium");
    session.setThinkingLevel("high");
    const continued = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: runDetails(live).id, prompt: "THINKING:successor" },
        "thinking-successor",
      ),
    );
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.notEqual(runDetails(continued).id, runDetails(live).id);
    assert.equal(runDetails(continued).sessionId, runDetails(live).sessionId);
    assert.equal(runDetails(continued).thinking, "off");
    assert.equal(requestFor("THINKING:successor").nativeThinking, "off");
    assert.equal(session.thinkingLevel, "high");
    const oldPid = requestFor("THINKING:successor").pid;
    assert.equal(oldPid, requestFor("HOLD:first").pid, "warm successor reuses the actor");
    const directory = runDir(runDetails(live).id);
    const oldActor = readActorIdentity(directory);
    await childRegistered(runDetails(live).id);
    const stopped = await call(
      "agent_runs",
      { action: "stop", id: runDetails(continued).id },
      "thinking-stop-before-cold",
    );
    assert.equal(stopped.isError, false, JSON.stringify(stopped));
    await until(() => {
      try {
        process.kill(oldPid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }, "warm actor actually exits before cold continuation");
    await until(
      () => fs.existsSync(path.join(directory, `exit-${oldActor.token}.json`)),
      "launcher publishes the warm actor's observed exit",
    );
    const exited = await call(
      "agent_runs",
      { action: "inspect", id: runDetails(continued).id },
      "thinking-predecessor-exit",
    );
    assert.equal(runDetails(exited).process?.live, false);
    assert.equal(runDetails(exited).process?.exitKnown, true);
    assert.equal(runDetails(exited).process?.exit?.pid, oldPid);
    session.setThinkingLevel("medium");
    const cold = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: runDetails(continued).id, prompt: "THINKING:cold-successor" },
        "thinking-cold-successor",
      ),
    );
    assert.equal(cold.isError, false, JSON.stringify(cold));
    assert.notEqual(runDetails(cold).id, runDetails(continued).id);
    assert.equal(runDetails(cold).sessionId, runDetails(live).sessionId);
    assert.notEqual(requestFor("THINKING:cold-successor").pid, oldPid);
    assert.equal(runDetails(cold).thinking, "off");
    assert.equal(requestFor("THINKING:cold-successor").nativeThinking, "off");
    assert.equal(session.model, model);
    assert.equal(session.thinkingLevel, "medium", "cold continuation leaves parent unchanged");
    console.log(
      JSON.stringify({
        phase,
        parentThinking: session.thinkingLevel,
        coldPredecessorExit: runDetails(exited).process?.exit,
        requests: requests().map(({ prompt, pid, model: selected, nativeThinking }) => ({
          prompt,
          pid,
          model: selected,
          nativeThinking,
        })),
      }),
    );
  } else if (phase === "seed" || phase === "receipt" || phase === "receipt-sessionless") {
    const prompt = "HOLD:first\n  EXACT untouched prompt Ω\n";
    const receipt = await call(
      "delegate",
      { prompt, model: "single-agent-fixture/literal-model" },
      "launch-original",
    );
    assert.equal(receipt.isError, false, JSON.stringify(receipt));
    assert.equal(runDetails(receipt).receipt, "launch");
    runId = runDetails(receipt).id;
    await until(
      () => requests().some((request) => request.prompt === prompt),
      "actual child native provider starts",
    );
    assert.equal(fs.existsSync(path.join(runDir(currentRunId()), "result.json")), false);
    assert.equal(runDetails(receipt).completed, false);
    const observedRequest = requestFor(prompt);
    assert.equal(observedRequest.root, manager.getSessionId());
    assert.equal(observedRequest.parent, manager.getSessionId());
    const nativeContext = JSON.stringify(observedRequest.context);
    assert.match(nativeContext, /NATIVE_PROJECT_INSTRUCTION_4289/);
    assert.doesNotMatch(nativeContext, /OBSOLETE_PROFILE_BODY|<subagent_role>|<task>/);
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        runId,
        sessionFile: manager.getSessionFile(),
        sessionId: manager.getSessionId(),
        pid: process.pid,
        childPid: observedRequest.pid,
      }),
    );
    if (phase !== "seed") {
      // Inspection observes held work without waiting for, waking or interrupting it.
      const held = await call("agent_runs", { action: "inspect", id: runId }, "inspect-held");
      assert.equal(held.isError, false, JSON.stringify(held));
      assert.equal(runDetails(held).status, "running");
      assert.equal(runDetails(held).completed, false);
      assert.equal(runDetails(held).process?.live, true);
      assert.equal(
        fs.existsSync(path.join(runDir(currentRunId()), "stop-acknowledged.json")),
        false,
      );
      assert.equal(requests().filter((request) => request.prompt === prompt).length, 1);
      faux.setResponses([fauxAssistantMessage("NOTIFICATION_PROCESSED")]);
      fs.writeFileSync(path.join(root, "release-first"), "release");
      await until(() => notices().length === 1, "actual native completion publishes");
      await session.waitForIdle();
      assert.match(
        noticeContent(),
        /: completed\. \[\d+ turns?, \d+ compactions?, \$\d+\.\d{2}\] \nCHILD_LITERAL_RESULT:HOLD:first/,
      );
      assert.equal(resultEntries("launch-original").length, 1);
      assert.equal(session.getSessionStats().cost, 0);
      // Inspection scans completions before rendering; a duplicate would steer this turn.
      const inspection = await call(
        "agent_runs",
        { action: "inspect", id: runId },
        "inspect-complete",
      );
      assert.equal(
        runDetails(inspection).process?.live,
        true,
        "idle actor stays messageable while main attached",
      );
      assert.equal(runDetails(inspection).nativeReceipt, notices()[0]?.id);
      assert.equal(notices().length, 1, "a later completion scan publishes no duplicate");
      const owned = path.dirname(runDir(currentRunId()));
      const effects = () =>
        JSON.stringify({
          runs: fs.readdirSync(owned).sort(),
          commands: fs.readdirSync(path.join(runDir(currentRunId()), "commands")).sort(),
          requests: requests().length,
          notices: notices().length,
        });
      const before = effects();
      const model = "single-agent-fixture/literal-model";
      /** @type {[string, import("@earendil-works/pi-ai").JsonObject][]} */
      const retiredCalls = [
        ["delegate", { prompt: "RETIRED_BLOCKING_LAUNCH", model, async: false }],
        ["delegate", { prompt: "RETIRED_ASYNC_FLAG", model, async: true }],
        ["agent_runs", { action: "wait", id: runId }],
        ["agent_runs", { action: "continue", id: runId, prompt: "RETIRED_WAIT", async: false }],
      ];
      for (const [index, [tool, args]] of retiredCalls.entries()) {
        const rejected = await call(tool, args, `retired-blocking-${index}`);
        assert.equal(rejected.isError, true, JSON.stringify(rejected));
        assert.match(contentText(rejected), new RegExp(`^Validation failed for tool "${tool}"`));
        assert.equal(effects(), before, "native validation rejects retired input before effects");
      }
    }
  } else if (phase.startsWith("park")) {
    const model = "single-agent-fixture/literal-model";
    const childCwd = path.join(root, "parked-child-worktree");
    if (phase === "park-wake-outcome") {
      fs.mkdirSync(childCwd);
    }
    const receipt = await call(
      "delegate",
      { prompt: "PARK_FIRST", model, ...(phase === "park-wake-outcome" ? { name: "moved" } : {}) },
      "park-launch",
    );
    runId = runDetails(receipt).id;
    faux.setResponses([fauxAssistantMessage("PARK_NOTICE")]);
    await until(() => notices().length === 1, "first child completion publishes");
    await session.waitForIdle();
    if (phase === "park-wake-outcome") {
      faux.setResponses([fauxAssistantMessage("PARK_MOVED_NOTICE")]);
      const moved = await settled(
        await call(
          "agent_runs",
          { action: "continue", id: runId, prompt: "PARK_MOVED", cwd: childCwd },
          "move-before-parking",
        ),
      );
      assert.equal(runDetails(moved).status, "completed");
      assert.equal(runDetails(moved).cwd, childCwd);
    }
    const first = requestFor(phase === "park-wake-outcome" ? "PARK_MOVED" : "PARK_FIRST");
    // The woken child of park-exposure must still load the tool its saved settings defer.
    const next = exposure === undefined ? "PARK_SECOND" : "EXPOSURE_PROBE";
    if (phase === "park-shells") {
      const actor = readActorIdentity(runDir(currentRunId()));
      const ledger = path.join(runDir(currentRunId()), "shells", actor.token);
      const sleepers = Array.from({ length: 4 }, () =>
        spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
          detached: true,
          stdio: "ignore",
        }),
      );
      const stop = async (
        /** @type {import("node:child_process").ChildProcess | undefined} */ child,
      ) => {
        assert.ok(child !== undefined, "expected a sleeper process");
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise((resolve) => {
            child.once("exit", resolve);
          });
          child.kill("SIGKILL");
          await exited;
        }
      };
      try {
        await Promise.all(
          sleepers.map(
            (child) =>
              new Promise((resolve) => {
                child.once("spawn", resolve);
              }),
          ),
        );
        const claims = sleepers.map((child) => ({ ...ownIdentity(child.pid), token: actor.token }));
        assert.ok(claims.every((claim) => claim.identity !== "unverified"));
        await stop(sleepers[0]);
        Array.from({ length: 580 }).forEach((_, index) => {
          write(path.join(ledger, `history-${index}.json`), claims[0]);
        });
        const claim = (/** @type {string} */ name, /** @type {unknown} */ identity) =>
          write(path.join(ledger, name), identity);
        claim("live.json", claims[1]);
        const polls = () => {
          const file = path.join(root, "shell-polls.jsonl");
          return fs.existsSync(file) ? shellPolls() : [];
        };
        const advance = async (/** @type {number} */ elapsed) => {
          writeFileAtomic.sync(path.join(root, "advance-clock"), String(elapsed));
          await until(
            () =>
              fs.existsSync(path.join(root, "clock-advanced")) &&
              fs.readFileSync(path.join(root, "clock-advanced"), "utf8") === String(elapsed),
            `the actor checks its clock at offset ${elapsed}`,
          );
        };
        fs.writeFileSync(path.join(root, "advance-clock"), "");
        await until(
          () => polls().some((poll) => poll.scans > 0 && poll.opens.includes("live.json")),
          "the idle actor validates its live owned shell",
        );
        await advance(0);
        const from = polls().length;
        await until(() => polls().length >= from + 3, "three completed live-shell parking checks");
        assert.ok(
          polls()
            .slice(from)
            .every(
              (poll) =>
                poll.scans === 0 && poll.opens.length === 1 && poll.opens[0] === "live.json",
            ),
          "a live witness avoids rereading the historical shell set on recurring idle checks",
        );
        const rescan = async (
          /** @type {() => void | Promise<void>} */ change,
          /** @type {string} */ name,
        ) => {
          const start = polls().length;
          await change();
          await until(
            () =>
              polls()
                .slice(start)
                .some((poll) => poll.scans > 0 && poll.opens.includes(name)),
            `the actor revalidates the current shell set and discovers ${name}`,
          );
          assert.equal(fs.existsSync(path.join(runDir(currentRunId()), "parked.json")), false);
          assert.equal(fs.existsSync(path.join(runDir(currentRunId()), "park-failed.json")), false);
        };
        await rescan(async () => {
          claim("new.json", claims[2]);
          await stop(sleepers[1]);
        }, "new.json");
        await rescan(() => {
          claim("renamed.json", claims[2]);
          fs.unlinkSync(path.join(ledger, "new.json"));
        }, "renamed.json");
        await rescan(() => {
          claim("replacement.json", claims[2]);
          claim("renamed.json", claims[0]);
        }, "replacement.json");
        const clearing = polls().length;
        await stop(sleepers[2]);
        await until(
          () =>
            polls()
              .slice(clearing)
              .some((poll) => poll.scans > 0 && poll.opens.includes("replacement.json")),
          "the actor observes the last owned shell has exited",
        );
        const resident = () => {
          for (const name of ["actor.lock/parking.json", "parked.json", "park-failed.json"]) {
            assert.equal(
              fs.existsSync(path.join(runDir(currentRunId()), name)),
              false,
              `a fresh five-minute shell-free interval is required before ${name}`,
            );
          }
        };
        resident();
        let cleared = polls().length;
        await advance(299999);
        resident();
        assert.equal(polls().length, cleared, "shell-free idle does not rescan historical shells");

        const entering = polls().length;
        faux.setResponses([fauxAssistantMessage("PARK_SHELL_NOTICE")]);
        const continued = await call(
          "agent_runs",
          { action: "continue", id: runId, prompt: "HOLD:parkshells" },
          "park-short-shell",
        );
        assert.equal(continued.isError, false, JSON.stringify(continued));
        await until(
          () => requests().some((request) => request.prompt === "HOLD:parkshells"),
          "the native actor enters the turn its shell will outlive",
        );
        claim("short.json", claims[3]);
        fs.writeFileSync(path.join(root, "release-parkshells"), "");
        await until(() => notices().length === 2, "the shell-owning turn completes");
        await session.waitForIdle();
        await until(
          () =>
            polls()
              .slice(entering)
              .some((poll) => poll.scans > 0 && poll.opens.includes("short.json")),
          "the idle actor discovers its shell before the five-minute deadline",
        );
        await advance(539999);
        const exiting = polls().length;
        await stop(sleepers[3]);
        await until(
          () =>
            polls()
              .slice(exiting)
              .some((poll) => poll.scans > 0 && poll.opens.includes("short.json")),
          "the actor observes its short-lived shell exit before the original idle deadline",
        );
        resident();
        cleared = polls().length;
        await advance(599999);
        resident();
        await advance(839998);
        resident();
        assert.equal(polls().length, cleared, "the renewed interval does not rescan shell history");
        await advance(839999);
      } finally {
        await Promise.all(sleepers.map(stop));
      }
    }
    if (phase !== "park-shells") {
      fs.writeFileSync(path.join(root, "advance-clock"), "");
    }
    const parked = path.join(runDir(currentRunId()), "parked.json");
    if (phase === "park-orphan") {
      // This owner dies while the child's native save is blocked (official Pi stays resident).
      const forked = typeof sdk.writeWorkingSession === "function";
      await until(
        () => fs.existsSync(path.join(root, forked ? "save-held" : "clock-advanced")),
        "parking preparation blocks",
      );
      fs.writeFileSync(
        seedFile,
        JSON.stringify({
          runId,
          sessionId: manager.getSessionId(),
          sessionFile: manager.getSessionFile(),
          childPid: first.pid,
        }),
      );
      process.kill(process.pid, "SIGKILL");
    }
    if (phase === "park-command") {
      // A continuation enqueued while the native save is held runs only after its release.
      const forked = typeof sdk.writeWorkingSession === "function";
      await until(
        () => fs.existsSync(path.join(root, forked ? "save-held" : "clock-advanced")),
        "parking preparation blocks",
      );
      faux.setResponses([fauxAssistantMessage("PARK_RACED_NOTICE")]);
      const commands = path.join(runDir(currentRunId()), "commands");
      const earlier = fs.readdirSync(commands).length;
      const continued = call(
        "agent_runs",
        { action: "continue", id: runId, prompt: "PARK_RACED" },
        "park-raced",
      );
      await until(
        () => fs.readdirSync(commands).length > earlier,
        "continuation is enqueued during the held save",
      );
      fs.writeFileSync(path.join(root, "release-save"), "");
      const accepted = await continued;
      assert.equal(accepted.isError, false, JSON.stringify(accepted));
      const raced = await settled(runDetails(accepted).id, "raced continuation completes");
      assert.equal(runDetails(raced).result?.status, "completed");
      const second = requestFor("PARK_RACED");
      assert.equal(second.pid, first.pid, "the resident actor runs it");
    } else if (typeof sdk.writeWorkingSession !== "function") {
      // Official Pi cannot capture exact working state, so the actor stays resident.
      await until(() => fs.existsSync(path.join(root, "clock-advanced")), "idle period passes");
      faux.setResponses([fauxAssistantMessage("RESIDENT_NOTICE")]);
      await call("agent_runs", { action: "continue", id: runId, prompt: next }, "stay");
      await until(() => requests().some((request) => request.prompt === next), "turn");
      const second = requestFor(next);
      assert.equal(second.pid, first.pid);
      assert.deepEqual(
        ["parked.json", "park-failed.json"].filter((name) =>
          fs.existsSync(path.join(runDir(currentRunId()), name)),
        ),
        [],
      );
    } else {
      const outcome = path.join(
        runDir(currentRunId()),
        [
          "park",
          "park-pruned",
          "park-shells",
          "park-wake-outcome",
          "park-sdk-outcome",
          "park-exposure",
        ].includes(phase)
          ? "parked.json"
          : "park-failed.json",
      );
      await until(() => fs.existsSync(outcome), "idle actor exits with a truthful park outcome");
      await until(() => {
        try {
          process.kill(first.pid, 0);
          return false;
        } catch {
          return true;
        }
      }, "parked actor process exits");
      // The exited actor keeps its broker identity; no departure is announced.
      await childRegistered(runId);
      if (phase === "park-failed") {
        // A failed final capture never falls back to a journal-only reopen.
        const refused = await call(
          "agent_runs",
          { action: "continue", id: runId, prompt: "PARK_SECOND" },
          "park-refused",
        );
        assert.equal(refused.isError, true, JSON.stringify(refused));
        assert.match(contentText(refused), /without saving its exact working state/);
        assert.equal(fs.existsSync(parked), false);
        assert.equal(
          requests().some((request) => request.prompt === "PARK_SECOND"),
          false,
        );
        assert.equal(publishedRecords("native-actor-starts.jsonl").length, 1);
      } else if (phase === "park-wake-outcome") {
        await failedWake(parked, childCwd, runId);
      } else if (phase === "park-sdk-outcome") {
        await failedSdkWake(parked, runId);
      } else {
        await parkedAuthority(parked, runId);
        faux.setResponses([fauxAssistantMessage("PARK_SECOND_NOTICE")]);
        const resumed = await call(
          "agent_runs",
          { action: "continue", id: runId, prompt: next },
          "park-continue",
        );
        assert.equal(resumed.isError, false, JSON.stringify(resumed));
        await until(
          () => requests().some((request) => request.prompt === next),
          "restored actor runs the next turn",
        );
        const second = requestFor(next);
        assert.notEqual(second.pid, first.pid);
        assert.match(JSON.stringify(second.context), /CHILD_LITERAL_RESULT:PARK_FIRST/);
        assert.equal(requests().filter((request) => request.prompt === "PARK_FIRST").length, 1);
        assert.equal(fs.existsSync(parked), false);
        const journal = fs
          .readdirSync(runDir(currentRunId()))
          .find((name) => name.endsWith(".jsonl"));
        const saved = fs.readFileSync(path.join(runDir(currentRunId()), journal ?? ""), "utf8");
        assert.match(
          saved,
          /"customType":"park-fixture-save"/,
          "save-handler entries survive restore",
        );
      }
    }
    if (exposure !== undefined) {
      await until(() => notices().length === 2, "the continued child's turn completes");
      probeCalled(exposure.declared);
    }
  } else if (phase.startsWith("crash-")) {
    faux.setResponses([fauxAssistantMessage("RECOVERY_NOTIFICATION")]);
    await until(() => false, "must die at actual native append boundary");
  } else if (phase === "resume" || phase === "reopen") {
    assert.notEqual(process.pid, seed?.pid);
    faux.setResponses([fauxAssistantMessage("RECOVERY_NOTIFICATION")]);
    await until(() => notices().length === 1, "fresh native parent receives canonical completion");
    await session.waitForIdle();
    assert.equal(resultEntries("launch-original").length, 1);
    assert.match(noticeContent(), /: stopped\./);
    const inspection = await call(
      "agent_runs",
      { action: "inspect", id: currentRunId() },
      `inspect-${phase}`,
    );
    assert.equal(runDetails(inspection).completed, true);
    assert.equal(runDetails(inspection).nativeReceipt, notices()[0]?.id);
    assert.equal(
      requests().filter((request) => request.prompt?.startsWith("HOLD:first") === true).length,
      1,
    );
  } else if (phase === "bash-before-registration") {
    const prefixReady = path.join(root, "prefix-shell.pid"),
      release = path.join(root, "release-prefix");
    fs.writeFileSync(
      path.join(root, "ticker.mjs"),
      `import fs from 'node:fs';fs.writeFileSync(${JSON.stringify(path.join(root, "original-work-started"))},'started');setInterval(()=>{},1000);`,
    );
    const file = path.join(agentDir, "settings.json"),
      configured = readValidated(SettingsSchema, file);
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...configured,
        shellCommandPrefix: `echo $$ > ${JSON.stringify(prefixReady)}; while [ ! -e ${JSON.stringify(release)} ]; do sleep 0.01; done;`,
      }),
    );
    const launched = await call(
      "delegate",
      {
        prompt: "BASH_HOLD_LITERAL",
        model: "single-agent-fixture/literal-model",
      },
      "prefix-held-launch",
    );
    const id = runDetails(launched).id;
    await until(() => fs.existsSync(prefixReady), "actual native shell enters configured prefix");
    const pid = Number(fs.readFileSync(prefixReady, "utf8"));
    const actorPid = firstRequest().pid;
    process.kill(actorPid, "SIGKILL");
    const dead = (/** @type {number} */ target) => {
      try {
        process.kill(target, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    };
    await until(() => dead(actorPid), "actor actually dies before recorder execution");
    try {
      fs.writeFileSync(release, "release");
      await until(() => dead(pid), "unregistered shell refuses original work after owner crash");
      assert.equal(fs.existsSync(path.join(root, "original-work-started")), false);
      assert.equal(fs.existsSync(path.join(runDir(id), "result.json")), false);
    } finally {
      if (!dead(pid)) {
        killIfPresent(-pid);
      }
    }
    const continued = await settled(
      await call(
        "agent_runs",
        { action: "continue", id, prompt: "AFTER_NATIVE_ACTOR_CRASH" },
        "continue-crashed-actor",
      ),
    );
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.equal(runDetails(continued).status, "completed");
    assert.notEqual(runDetails(continued).id, id);
    const interrupted = await call(
      "agent_runs",
      { action: "inspect", id },
      "inspect-superseded-interrupted-run",
    );
    assert.equal(runDetails(interrupted).process?.live, true, "replacement remains messageable");
    assert.equal(
      runDetails(interrupted).status,
      "interrupted",
      "replacement actor liveness must not resurrect an unfinished predecessor",
    );
    assert.equal(runDetails(interrupted).completed, false, "no predecessor result was fabricated");
    const inventory = await call("agent_runs", { action: "list" }, "list-after-actor-crash");
    assert.equal(runsDetails(inventory).runs.find((run) => run.id === id)?.status, "interrupted");
    assert.equal(fs.existsSync(path.join(runDir(id), "result.json")), false);
  } else if (
    phase === "bash-seed" ||
    phase === "bash-seed-paused" ||
    phase === "bash-parent-reuse" ||
    phase.startsWith("bash-shutdown-")
  ) {
    const zone = process.env.TZ;
    if (phase === "bash-shutdown-timezone") {
      // Only this fixture process and its children record identities in another zone.
      process.env.TZ = "UTC0";
    }
    fs.writeFileSync(
      path.join(root, "ticker.mjs"),
      `import fs from 'node:fs'; import {spawn} from 'node:child_process';\nconst root=${JSON.stringify(root)}; if(!process.argv.includes('--descendant')) { const child=spawn(process.execPath,[process.argv[1],'--descendant'],{stdio:'ignore'}); fs.writeFileSync(root+'/shell-family.json.tmp',JSON.stringify({pid:process.pid,descendant:child.pid})); fs.renameSync(root+'/shell-family.json.tmp',root+'/shell-family.json'); }\nfs.writeFileSync(root+'/heartbeat-'+process.pid,'ready'); setInterval(()=>fs.appendFileSync(root+'/heartbeat-'+process.pid,'tick\\n'),20);`,
    );
    const receipt = await call(
      "delegate",
      { prompt: "BASH_HOLD_LITERAL", model: "single-agent-fixture/literal-model" },
      "bash-launch",
    );
    assert.equal(receipt.isError, false);
    runId = runDetails(receipt).id;
    await until(
      () => fs.existsSync(path.join(root, "shell-family.json")),
      "native bash launches real owned shell family",
    );
    const family = readValidated(FamilySchema, path.join(root, "shell-family.json"));
    await until(
      () =>
        [family.pid, family.descendant].every((pid) =>
          fs.existsSync(path.join(root, `heartbeat-${pid}`)),
        ),
      "both real shell descendants publish readiness",
    );
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        runId,
        sessionFile: manager.getSessionFile(),
        sessionId: manager.getSessionId(),
        pid: process.pid,
        childPid: firstRequest().pid,
        family,
      }),
    );
    if (["bash-seed-paused", "bash-shutdown-stale", "bash-shutdown-timezone"].includes(phase)) {
      process.kill(firstRequest().pid, "SIGSTOP");
      await until(
        () =>
          spawnSync("ps", ["-p", String(firstRequest().pid), "-o", "state="], {
            encoding: "utf8",
          }).stdout.includes("T"),
        "suspend the actor's parent watcher to exercise cold process/shell recovery",
      );
    }
    if (phase.startsWith("bash-shutdown-")) {
      const processFile = path.join(runDir(currentRunId()), "actor.lock/process.json");
      const actor = readValidated(ActorIdentitySchema, processFile);
      const ledger = path.join(runDir(currentRunId()), "shells", actor.token);
      const original = path.join(ledger, publishedFiles(ledger)[0] ?? "");
      const shell = readValidated(ShellRecordSchema, original);
      const publishedAt = fs.statSync(original).mtime;
      const dead = (/** @type {number} */ pid) => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          assert.ok(hasErrorCode(error, "ESRCH"));
          return true;
        }
      };
      const signalIfLive = (/** @type {number} */ pid, /** @type {NodeJS.Signals} */ signal) => {
        if (!dead(pid)) {
          process.kill(pid, signal);
        }
      };
      const stopAcrossZones = async () => {
        const now = Date.now;
        process.env.TZ = "America/Los_Angeles";
        try {
          if (process.platform === "android") {
            // A controller clock correction must not disprove a live native owner.
            const claim = fs.readFileSync(processFile);
            Date.now = () => now() + 300000;
            await ensureActor(
              path.dirname(runDir(currentRunId())),
              readValidated(LaunchSchema, path.join(runDir(currentRunId()), "launch.json")),
            );
            assert.deepEqual(
              fs.readFileSync(processFile),
              claim,
              "clock advance and timezone mismatch retain the live actor without replacement",
            );
          }
          await runtime.dispose();
          const owned = [actor.pid, shell.pid, family.pid, family.descendant];
          if (process.platform === "linux") {
            await until(() => owned.every(dead), "zone-free Linux identities are stopped");
          } else {
            // Unzoned Darwin births from another zone stay ambiguous: refuse, never skip.
            const beat = path.join(root, `heartbeat-${family.pid}`),
              size = fs.statSync(beat).size;
            await until(() => fs.statSync(beat).size > size, "owned shell is not signalled");
            assert.equal(owned.some(dead), false, "no owned process was signalled");
          }
        } finally {
          Date.now = now;
          if (zone === undefined) {
            delete process.env.TZ;
          } else {
            process.env.TZ = zone;
          }
          const claimed = fs.existsSync(processFile)
            ? readValidated(ActorIdentitySchema, processFile).pid
            : actor.pid;
          for (const pid of new Set([claimed, actor.pid, shell.pid])) {
            signalIfLive(-pid, "SIGKILL");
          }
          await until(
            () => [claimed, actor.pid, shell.pid, family.pid, family.descendant].every(dead),
            "fixture cleanup stops the owned processes it left running",
          );
        }
      };
      const stopWithStaleClaims = async () => {
        if (phase === "bash-shutdown-stale-exited") {
          process.kill(actor.pid, "SIGKILL");
          await until(
            () =>
              fs.existsSync(path.join(runDir(currentRunId()), `exit-${actor.token}.json`)) &&
              dead(actor.pid),
            "native exit receipt proves the actor is gone",
          );
          const beat = path.join(root, `heartbeat-${family.pid}`),
            size = fs.statSync(beat).size;
          await until(() => fs.statSync(beat).size > size, "owned shell outlives its actor");
        }
        await nextBirthSecond();
        const idle = ["-e", "setInterval(()=>{},1000)"];
        const leader = spawn(process.execPath, idle, { detached: true, stdio: "ignore" });
        const member = spawn(process.execPath, idle, { stdio: "ignore" });
        assert.ok(leader.pid !== undefined && member.pid !== undefined);
        const extras = ["stale-leader", "stale-member", "ambiguous"].map((name) =>
          path.join(ledger, `${name}.json`),
        );
        try {
          const [leaderView, memberView, shellView] = [leader.pid, member.pid, shell.pid].map(
            processView,
          );
          assert.ok(
            leaderView !== undefined && memberView !== undefined && shellView !== undefined,
            "expected stand-in views",
          );
          assert.equal(leaderView.group, leader.pid, "detached stand-in leads its group");
          assert.notEqual(memberView.group, member.pid, "inherited-group stand-in is no leader");
          [leaderView, memberView].forEach((view) => {
            assert.notEqual(view.birth, "");
            assert.notEqual(view.birth, shellView.birth, "stand-in has a different birth");
          });
          extras.forEach((file) => {
            fs.writeFileSync(file, JSON.stringify(shell));
          });
          const names = publishedFiles(ledger);
          assert.equal(names.length, 4);
          // Stale PID reuse (group leader and not) and true ambiguity precede the verified shell.
          [
            { ...shell, pid: leader.pid },
            { ...shell, pid: member.pid },
            { ...shell, pid: member.pid, identity: "unverified" },
            shell,
          ].forEach((record, index) => {
            const file = path.join(ledger, names[index] ?? "");
            fs.writeFileSync(file, JSON.stringify(record));
            // Keep the shell's real publication time, as records published before PID reuse have.
            fs.utimesSync(file, publishedAt, publishedAt);
          });
          await runtime.dispose();
          await until(
            () => [actor.pid, shell.pid, family.pid, family.descendant].every(dead),
            "parent shutdown stops every verified target despite earlier stale shell claims",
          );
          assert.equal(dead(leader.pid), false, "the reused group leader is untouched");
          assert.equal(dead(member.pid), false, "the reused group member is untouched");
        } finally {
          extras.forEach((file) => {
            fs.rmSync(file, { force: true });
          });
          fs.writeFileSync(original, JSON.stringify(shell));
          signalIfLive(actor.pid, "SIGCONT");
          signalIfLive(-leader.pid, "SIGKILL");
          signalIfLive(member.pid, "SIGKILL");
        }
      };
      await (phase === "bash-shutdown-timezone" ? stopAcrossZones() : stopWithStaleClaims());
    } else if (phase === "bash-parent-reuse") {
      const file = path.join(path.dirname(runDir(currentRunId())), "attachment.json");
      const attachment = readValidated(AttachmentSchema, file);
      const publishedAt = fs.statSync(file).mtime;
      assert.equal(attachment.pid, process.pid);
      assert.equal(processView(process.pid).group, process.pid, "parent leads its native group");
      assert.notEqual(attachment.identity, "unverified");
      await nextBirthSecond();
      const beat = path.join(root, "parent-bystander-heartbeat");
      const bystander = spawn(
        process.execPath,
        [
          "-e",
          `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(beat)},'ready');setInterval(()=>fs.appendFileSync(${JSON.stringify(beat)},'tick\\n'),20);`,
        ],
        { detached: true, stdio: "ignore" },
      );
      assert.ok(bystander.pid !== undefined);
      bystander.unref();
      fs.writeFileSync(
        seedFile,
        JSON.stringify({ ...readValidated(SeedSchema, seedFile), bystanderPid: bystander.pid }),
      );
      await until(() => fs.existsSync(beat), "later native bystander publishes readiness");
      assert.notEqual(processView(bystander.pid).birth, processView(process.pid).birth);
      fs.writeFileSync(file, JSON.stringify({ ...attachment, pid: bystander.pid }));
      // Retain the attachment's original publication, as a claim predating PID reuse does.
      fs.utimesSync(file, publishedAt, publishedAt);
      process.kill(process.pid, "SIGKILL");
    } else if (phase === "bash-seed") {
      await assertLocalActorAcrossReload(runId);
      process.kill(process.pid, "SIGKILL");
    } else {
      process.kill(process.pid, "SIGKILL");
    }
  } else if (phase === "cold-actor-stop") {
    const directory = runDir(currentRunId());
    const processFile = path.join(directory, "actor.lock/process.json");
    const identity = readValidated(ActorIdentitySchema, processFile);
    const actorPublishedAt = fs.statSync(processFile).mtime;
    const ledger = path.join(directory, "shells", identity.token);
    const recordFile = path.join(ledger, publishedFiles(ledger)[0] ?? "");
    const shell = readValidated(ShellRecordSchema, recordFile);
    const publishedAt = fs.statSync(recordFile).mtime;
    // Another user's live PID answers the non-signaling probe with EPERM. PID 1 is excluded.
    const deniedProbe = (/** @type {number} */ pid) => {
      try {
        process.kill(pid, 0);
        return;
      } catch (error) {
        return isRecord(error) && typeof error.code === "string" ? error.code : undefined;
      }
    };
    const getuid = process.getuid;
    assert.ok(getuid !== undefined, "expected a unix uid");
    const deniedPid = spawnSync("ps", ["-A", "-o", "pid=", "-o", "uid="], { encoding: "utf8" })
      .stdout.trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
      .find(([pid = -1, uid = -1]) => pid > 1 && uid !== getuid() && deniedProbe(pid) === "EPERM")
      ?.at(0);
    if (deniedPid === undefined) {
      const superuser = getuid() === 0;
      assert.ok(superuser || process.platform !== "darwin", "macOS users always see root daemons");
      console.error(
        `Skipped permission-denied shell claims: ${superuser ? "root may signal every PID" : "no live PID owned by another user is visible"}.`,
      );
    } else if (process.platform !== "darwin") {
      console.error(
        `Skipped permission-denied birth proof on ${process.platform}: replacement is proven from native identity or clock, not the claim's write time; only the unverified refusal is checked.`,
      );
    }
    const birthProof = deniedPid !== undefined && process.platform === "darwin";
    const prompt = "RECOVER_QUEUED_SHELL_CONTINUATION";
    const blocked = await call(
      "agent_runs",
      { action: "continue", id: currentRunId(), prompt },
      "continue-before-orphan-stop",
    );
    assert.equal(blocked.isError, true, JSON.stringify(blocked));
    assert.match(JSON.stringify(blocked.content), /Owned native shell work remains live/);
    const pending = readValidated(SuccessorSchema, path.join(directory, "successor.json")).id;
    const pendingFiles = [
      path.join(runDir(pending), "launch.json"),
      path.join(directory, "commands", `${pending}.json`),
    ];
    const queued = pendingFiles.map((file) => fs.readFileSync(file));
    assert.equal(readValidated(CommandRecordSchema, pendingFiles[0] ?? "").prompt, prompt);
    assert.equal(fs.existsSync(path.join(directory, "admissions", `${pending}.json`)), false);
    const stillBlocked = await call(
      "agent_runs",
      { action: "continue", id: currentRunId(), prompt },
      "retry-while-orphan-shell-is-live",
    );
    assert.equal(stillBlocked.isError, true, JSON.stringify(stillBlocked));
    assert.match(JSON.stringify(stillBlocked.content), /Owned native shell work remains live/);
    const commands = () => publishedFiles(path.join(directory, "commands")).length;
    const beforeCommands = commands();
    await nextBirthSecond();
    const bystander = spawn(
      process.execPath,
      [
        "-e",
        `const fs=require('node:fs');setInterval(()=>fs.appendFileSync(${JSON.stringify(path.join(root, "bystander-heartbeat"))},'tick'),10);`,
      ],
      { stdio: "ignore" },
    );
    const stale = path.join(ledger, "reused-pid.json");
    const foreign = path.join(ledger, "permission-denied-pid.json");
    try {
      await until(() => fs.existsSync(path.join(root, "bystander-heartbeat")), "bystander ready");
      const beat = path.join(root, "bystander-heartbeat");
      const survives = async (/** @type {string} */ why) => {
        const size = fs.statSync(beat).size;
        await until(() => fs.statSync(beat).size > size, why);
      };
      try {
        fs.writeFileSync(processFile, JSON.stringify({ ...identity, pid: bystander.pid }));
        fs.utimesSync(processFile, actorPublishedAt, actorPublishedAt);
        const reusedActorContinue = await call(
          "agent_runs",
          { action: "continue", id: currentRunId(), prompt },
          "reused-actor-pid-cannot-mask-owned-shell",
        );
        assert.equal(reusedActorContinue.isError, true, JSON.stringify(reusedActorContinue));
        assert.match(
          JSON.stringify(reusedActorContinue.content),
          /Owned native shell work remains live/,
        );
        assert.equal(commands(), beforeCommands);
        await survives("reused actor PID survives the processed continuation refusal");
      } finally {
        fs.writeFileSync(processFile, JSON.stringify(identity));
        fs.utimesSync(processFile, actorPublishedAt, actorPublishedAt);
      }
      assert.ok(bystander.pid !== undefined, "expected a bystander pid");
      const view = processView(bystander.pid);
      assert.notEqual(view.group, bystander.pid, "bystander is not a group leader");
      assert.notEqual(view.birth, processView(shell.pid).birth, "bystander has a different birth");
      assert.notEqual(processView(process.pid).group, process.pid, "parent is not a group leader");
      for (const [index, mutation] of [
        { ...shell, identity: "wrong process birth" },
        { ...shell, identity: "unverified" },
        { ...shell, token: "foreign actor generation" },
        // Legacy or incomparable Android clocks cannot disprove this live bystander's claim.
        ...(process.platform === "android"
          ? [
              { ...shell, pid: bystander.pid, clock: undefined },
              {
                ...shell,
                pid: bystander.pid,
                clock: { ...shell.clock, namespace: "time:[0]" },
              },
            ]
          : []),
        // This live nonleader predates the rewritten claim, so macOS cannot disprove it.
        ...(process.platform === "darwin" ? [{ ...shell, pid: process.pid }] : []),
        // Another user's PID stays unproven when unverified, or when written after it was seen live.
        ...(deniedPid === undefined ? [] : [{ ...shell, pid: deniedPid, identity: "unverified" }]),
        ...(birthProof ? [{ ...shell, pid: deniedPid }] : []),
      ].entries()) {
        fs.writeFileSync(recordFile, JSON.stringify(mutation));
        // Every denial follows the actual controller processing the corrupted ledger.
        const denied = await call(
          "agent_runs",
          { action: "stop", id: currentRunId() },
          `bad-shell-${index}`,
        );
        assert.equal(denied.isError, true, JSON.stringify(denied));
        const unproven =
          mutation.pid === deniedPid
            ? /Actor liveness is ambiguous; no stop was sent/
            : /Cannot verify actor process identity/;
        assert.match(
          JSON.stringify(denied.content),
          mutation.token === shell.token ? unproven : /Foreign or missing native shell identity/,
        );
        assert.ok(seed !== undefined && seed.family !== undefined, "expected a shell family");
        process.kill(seed.family.pid, 0);
        process.kill(seed.family.descendant, 0);
        process.kill(bystander.pid ?? -1, 0);
        assert.equal(commands(), beforeCommands);
      }
      // A shell PID now held by a different-birth non-leader proves that claim's shell is gone.
      fs.writeFileSync(stale, JSON.stringify({ ...shell, pid: bystander.pid }));
      // The stale claim keeps the shell's publication time, which precedes the bystander's birth.
      fs.utimesSync(stale, publishedAt, publishedAt);
      const staleBytes = fs.readFileSync(stale);
      if (birthProof) {
        // ps elapsed age, not the controller's lstart reader, dates the foreign PID's birth.
        const age = spawnSync("ps", ["-p", String(deniedPid), "-o", "etime="], {
          encoding: "utf8",
        }).stdout.trim();
        assert.match(age, /^(\d+-)?(\d+:)?\d+:\d+$/);
        const [days, clock] = age.includes("-") ? age.split("-") : ["0", age];
        const [seconds = 0, minutes = 0, hours = 0] = (clock ?? "0:0:0")
          .split(":")
          .map(Number)
          .reverse();
        const born =
          Date.now() - ((Number(days) * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000;
        // The claim was published a minute before that birth, as one written before a reboot.
        fs.writeFileSync(foreign, JSON.stringify({ ...shell, pid: deniedPid }));
        fs.utimesSync(foreign, new Date(born - 60_000), new Date(born - 60_000));
      }
      const foreignBytes = birthProof ? fs.readFileSync(foreign) : undefined;
      fs.writeFileSync(recordFile, JSON.stringify(shell));
      const stopped = await call(
        "agent_runs",
        { action: "stop", id: currentRunId() },
        "orphan-stop",
      );
      assert.equal(stopped.isError, false, JSON.stringify(stopped));
      assert.equal(
        runDetails(stopped).stopRequest,
        undefined,
        "dead actor cannot read a stop command",
      );
      assert.equal(runDetails(stopped).stopAcknowledged, false);
      assert.equal(runDetails(stopped).completed, false);
      assert.equal(runDetails(stopped).process?.exitKnown, false);
      const dead = (/** @type {number} */ pid) => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return hasErrorCode(error, "ESRCH");
        }
      };
      await until(
        () => [shell.pid, seed?.family?.pid ?? -1, seed?.family?.descendant ?? -1].every(dead),
        "cold Stop kills actual orphan shell group",
      );
      if (birthProof) {
        assert.equal(deniedProbe(deniedPid), "EPERM", "birth proof, not exit, released the claim");
      }
      assert.equal(commands(), beforeCommands);
      assert.equal(fs.existsSync(path.join(directory, "stop-acknowledged.json")), false);
      assert.equal(fs.existsSync(path.join(directory, "result.json")), false);
      await survives("unrelated process survives completed cold Stop");
      const reused = await call(
        "agent_runs",
        { action: "stop", id: currentRunId() },
        "stale-only-stop",
      );
      assert.equal(reused.isError, false, JSON.stringify(reused));
      assert.equal(runDetails(reused).stopRequest, undefined);
      assert.match(runDetails(reused).note ?? "", /No matching live actor or owned shell/);
      await survives("reused PID survives Stop of its stale claim");
      const distinct = await call(
        "agent_runs",
        { action: "continue", id: currentRunId(), prompt: "DO_NOT_REPLACE_QUEUED_PROMPT" },
        "refuse-distinct-prompt-after-orphan-stop",
      );
      assert.equal(distinct.isError, true, JSON.stringify(distinct));
      assert.match(JSON.stringify(distinct.content), /awaiting native admission.*retry/i);
      const retryWithout = async (/** @type {string} */ file, /** @type {RegExp} */ expected) => {
        const held = `${file}.held`;
        fs.renameSync(file, held);
        try {
          // Remove actual published ownership/command evidence, never invent a receipt.
          const refused = await call(
            "agent_runs",
            { action: "continue", id: pending, prompt },
            `retry-without-${path.basename(file)}`,
          );
          assert.equal(refused.isError, true, JSON.stringify(refused));
          assert.match(JSON.stringify(refused.content), expected);
          assert.equal(fs.existsSync(path.join(directory, "admissions", `${pending}.json`)), false);
        } finally {
          fs.renameSync(held, file);
        }
      };
      /** @type {[string | undefined, RegExp][]} */
      const retries = [
        [pendingFiles[1], /awaiting native admission.*retry/i],
        [processFile, /Actor launch is ambiguous/],
      ];
      for (const [file, expected] of retries) {
        await retryWithout(file ?? "", expected);
      }
      const recovered = await settled(
        await call(
          "agent_runs",
          { action: "continue", id: currentRunId(), prompt },
          "retry-queued-prompt-after-orphan-stop",
        ),
      );
      assert.equal(recovered.isError, false, JSON.stringify(recovered));
      assert.equal(runDetails(recovered).id, pending, "retry resumes the same durable run");
      assert.equal(runDetails(recovered).result?.status, "completed");
      assert.equal(runDetails(recovered).output?.text ?? "", `CHILD_LITERAL_RESULT:${prompt}`);
      assert.equal(
        runDetails(recovered).sessionFile,
        readValidated(LaunchSchema, pendingFiles[0] ?? "").sessionFile,
      );
      assert.deepEqual(
        pendingFiles.map((file) => fs.readFileSync(file)),
        queued,
      );
      assert.equal(commands(), beforeCommands, "retry does not enqueue another execution");
      assert.equal(fs.existsSync(path.join(runDir(pending), "successor.json")), false);
      assert.equal(fs.existsSync(path.join(directory, "result.json")), false);
      assert.equal(
        readValidated(AdmissionSchema, path.join(directory, "admissions", `${pending}.json`)).runId,
        pending,
        "the actual replacement actor admits the saved command",
      );
      assert.deepEqual(
        requests().map((request) => request.prompt),
        ["BASH_HOLD_LITERAL", prompt],
        "the first prompt is neither lost nor replayed and distinct retries never execute",
      );
      const journal = sdk.SessionManager.open(runDetails(recovered).sessionFile ?? "");
      assert.equal(
        journal
          .getEntries()
          .filter(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "user" &&
              JSON.stringify(entry.message.content).includes(prompt),
          ).length,
        1,
        "exactly one recovered prompt reaches the real native journal",
      );
      assert.deepEqual(
        fs.readFileSync(stale),
        staleBytes,
        "stale claim did not block continuation",
      );
      if (birthProof) {
        assert.deepEqual(fs.readFileSync(foreign), foreignBytes, "foreign claim did not block");
        assert.equal(deniedProbe(deniedPid), "EPERM", "the permission-denied PID stayed live");
      }
      assert.equal(
        fs.existsSync(recordFile),
        false,
        "handoff pruned the dead orphan shell witness",
      );
      await survives("reused PID survives the continuation");
    } finally {
      fs.rmSync(stale, { force: true });
      fs.rmSync(foreign, { force: true });
      if (fs.existsSync(recordFile)) {
        fs.writeFileSync(recordFile, JSON.stringify(shell));
      }
      assert.ok(bystander.pid !== undefined, "expected the bystander pid");
      process.kill(bystander.pid, "SIGKILL");
    }
  } else if (phase === "cold-stop") {
    assert.ok(seed !== undefined && seed.family !== undefined, "expected a shell family");
    const family = seed.family;
    const heartbeat = path.join(root, `heartbeat-${family.pid}`);
    const before = fs.statSync(heartbeat).size;
    await until(
      () => fs.statSync(heartbeat).size > before,
      "native shell keeps executing after actual main SIGKILL",
    );
    const processFile = path.join(runDir(currentRunId()), "actor.lock/process.json");
    const identity = readValidated(ActorIdentitySchema, processFile);
    fs.writeFileSync(
      processFile,
      JSON.stringify({ ...identity, identity: "different process birth" }),
    );
    try {
      const denied = await call(
        "agent_runs",
        { action: "stop", id: currentRunId() },
        "mismatched-stop",
      );
      assert.equal(denied.isError, true);
      process.kill(identity.pid, 0);
      process.kill(family.pid, 0);
      process.kill(family.descendant, 0);
      assert.equal(
        fs.existsSync(path.join(runDir(currentRunId()), "stop-acknowledged.json")),
        false,
      );
    } finally {
      fs.writeFileSync(processFile, JSON.stringify(identity));
    }
    const ledger = path.join(runDir(currentRunId()), "shells", identity.token);
    const shell = readValidated(
      ShellRecordSchema,
      path.join(ledger, publishedFiles(ledger)[0] ?? ""),
    );
    const kill = process.kill.bind(process);
    let stopping = false,
      raced = false;
    let stop;
    try {
      kill(identity.pid, "SIGSTOP");
      await until(
        () =>
          spawnSync("ps", ["-p", String(identity.pid), "-o", "state="], {
            encoding: "utf8",
          }).stdout.includes("T"),
        "actor is stopped before the controller sends SIGTERM",
      );
      process.kill = (pid, signal) => {
        const sent = kill(pid, signal);
        if (pid === -identity.pid && signal === "SIGTERM") {
          stopping = true;
        }
        if (stopping && pid === shell.pid && signal === 0 && !raced) {
          raced = true;
          // The real liveness syscall succeeded. Let native abort reap the shell
          // before the controller's following birth-identity lookup.
          kill(identity.pid, "SIGCONT");
          const gone = spawnSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `import {setTimeout as delay} from 'node:timers/promises';
             const deadline=Date.now()+10000;
             for (;;) {
               try { process.kill(${shell.pid},0); }
               catch(error) { if(error.code==='ESRCH') break; throw error; }
               if(Date.now()>deadline) throw new Error('native abort did not reap shell');
               await delay(10);
             }`,
            ],
            { encoding: "utf8", timeout: 15000 },
          );
          assert.equal(gone.status, 0, gone.stderr);
        }
        return sent;
      };
      stop = await call("agent_runs", { action: "stop", id: currentRunId() }, "cold-stop");
    } finally {
      process.kill = kill;
      try {
        kill(identity.pid, "SIGCONT");
      } catch (error) {
        assert.ok(hasErrorCode(error, "ESRCH"));
      }
    }
    assert.equal(raced, true, "native shell exits between successful liveness and birth lookup");
    assert.equal(stop.isError, false, JSON.stringify(stop));
    assert.equal(runDetails(stop).stopAcknowledged, false);
    assert.equal(runDetails(stop).process?.exitKnown, false);
    await until(
      () => fs.existsSync(path.join(runDir(currentRunId()), "stop-acknowledged.json")),
      "native actor actually handles stop",
    );
    const dead = (/** @type {number} */ pid) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    };
    await until(
      () => [identity.pid, family.pid, family.descendant].every(dead),
      "actor and actual native shell/descendant exit",
    );
    assert.equal(
      readValidated(ResultSchema, path.join(runDir(currentRunId()), "result.json")).status,
      "stopped",
    );
    const inspected = await call(
      "agent_runs",
      { action: "inspect", id: currentRunId() },
      "stopped-inspect",
    );
    assert.equal(runDetails(inspected).process?.live, false);
    assert.equal(
      runDetails(inspected).process?.exitKnown,
      false,
      "a cold liveness proof cannot invent the unavailable process exit code",
    );
  } else if (phase === "resume-stopped-bash") {
    await until(
      () =>
        notices().some(
          (notice) => isCompletionIdentity(notice.details) && notice.details.id === runId,
        ),
      "resumed parent observes the child's stopped result",
    );
    await session.waitForIdle();
    const original = readValidated(LaunchSchema, path.join(runDir(currentRunId()), "launch.json"));
    const continued = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: currentRunId(), prompt: "INSPECT_INTERRUPTED_WORK" },
        "resume-stopped-child",
      ),
    );
    assert.equal(continued.isError, false, JSON.stringify(continued));
    assert.equal(runDetails(continued).sessionId, original.sessionId);
    assert.equal(runDetails(continued).sessionFile, original.sessionFile);
    assert.equal(
      runDetails(continued).output?.text ?? "",
      "CHILD_LITERAL_RESULT:INSPECT_INTERRUPTED_WORK",
    );
    const resumed = requestFor("INSPECT_INTERRUPTED_WORK");
    assert.notEqual(resumed.pid, seed?.childPid);
    assert.match(JSON.stringify(resumed.context), /owned-native-shell/);
    assert.equal(
      requests().filter((request) => request.prompt === "BASH_HOLD_LITERAL").length,
      1,
      "continuation retains the old conversation without replaying its interrupted command",
    );
  } else if (phase === "foreign" || phase === "fork-owner") {
    assert.notEqual(manager.getSessionId(), seed?.sessionId);
    const listed = await call("agent_runs", { action: "list" }, "foreign-list");
    assert.deepEqual(runsDetails(listed).runs, []);
    const denied = await call(
      "agent_runs",
      { action: "inspect", id: seed?.runId ?? "" },
      "foreign-inspect",
    );
    assert.equal(denied.isError, true);
    assert.equal(notices().length, phase === "fork-owner" ? 1 : 0);
  } else if (phase === "cold-continue") {
    const receipt = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: seed?.runId ?? "", prompt: "COLD_FROZEN_LITERAL" },
        "cold-continue",
      ),
    );
    assert.equal(receipt.isError, false, JSON.stringify(receipt));
    const saved = readValidated(LaunchSchema, path.join(runDir(seed?.runId ?? ""), "launch.json"));
    assert.equal(runDetails(receipt).sessionFile, saved.sessionFile);
    assert.equal(runDetails(receipt).thinking, "high");
    assert.equal(runDetails(receipt).model, "single-agent-fixture/literal-model");
    const observed = requestFor("COLD_FROZEN_LITERAL");
    assert.notEqual(observed.pid, seed?.childPid);
    assert.match(JSON.stringify(observed.context), /EXACT untouched prompt Ω/);
    const startsBefore = new Set(requests().map((request) => request.pid)).size;
    fs.renameSync(saved.sessionFile, `${saved.sessionFile}.held`);
    try {
      const denied = await call(
        "agent_runs",
        { action: "continue", id: runDetails(receipt).id, prompt: "MUST_NOT_START_LITERAL" },
        "missing-session",
      );
      assert.equal(denied.isError, true);
      assert.equal(new Set(requests().map((request) => request.pid)).size, startsBefore);
    } finally {
      fs.renameSync(`${saved.sessionFile}.held`, saved.sessionFile);
    }
    const savedLaunch = path.join(runDir(runDetails(receipt).id), "launch.json");
    fs.renameSync(savedLaunch, savedLaunch + ".held");
    try {
      const denied = await call(
        "agent_runs",
        { action: "continue", id: runDetails(receipt).id, prompt: "MUST_NOT_START_LITERAL" },
        "missing-launch",
      );
      assert.equal(denied.isError, true);
      assert.equal(new Set(requests().map((request) => request.pid)).size, startsBefore);
    } finally {
      fs.renameSync(savedLaunch + ".held", savedLaunch);
    }
  } else if (
    [
      "queue-drop",
      "queue-drop-sessionless",
      "queue-drop-two",
      "queue-retain",
      "queue-retain-one",
      "queue-steer",
    ].includes(phase)
  ) {
    const receipt = await call(
      "delegate",
      { prompt: "HOLD:queue", model: "single-agent-fixture/literal-model" },
      "queued-launch",
    );
    assert.equal(receipt.isError, false);
    runId = runDetails(receipt).id;
    const queuedRuns = [{ id: runId, prompt: "HOLD:queue", release: "queue" }];
    await until(
      () => requests().some((request) => request.prompt === "HOLD:queue"),
      "native child provider starts",
    );
    if (phase !== "queue-drop" && phase !== "queue-drop-sessionless") {
      const second = await call(
        "delegate",
        {
          prompt: "HOLD:queuesecond",
          model: "single-agent-fixture/literal-model",
        },
        "queued-second-launch",
      );
      assert.equal(second.isError, false, JSON.stringify(second));
      queuedRuns.push({
        id: runDetails(second).id,
        prompt: "HOLD:queuesecond",
        release: "queuesecond",
      });
      await until(
        () => requests().some((request) => request.prompt === "HOLD:queuesecond"),
        "second independent child provider starts",
      );
    }
    const expectedIds = queuedRuns.map((run) => run.id).sort();
    const queuedIds = () => {
      const steering = session.agent.steeringMode;
      const followUp = session.agent.followUpMode;
      try {
        session.agent.steeringMode = "all";
        session.agent.followUpMode = "all";
        return session.agent
          .peekQueuedMessages()
          .filter(
            (message) => message.role === "custom" && message.customType === "agent-completion",
          )
          .map((message) =>
            "details" in message && isCompletionIdentity(message.details)
              ? message.details.id
              : undefined,
          )
          .sort((a, b) => (a ?? "").localeCompare(b ?? ""));
      } finally {
        session.agent.steeringMode = steering;
        session.agent.followUpMode = followUp;
      }
    };
    const scanCall = (/** @type {string} */ id) =>
      fauxAssistantMessage(
        [
          {
            type: "toolCall",
            id,
            name: "agent_runs",
            // Exercise a real tool boundary inside the active tool loop.
            arguments: { action: "inspect", id: runId ?? "", length: 4 },
          },
        ],
        { stopReason: "toolUse" },
      );
    /** @type {{ promise: Promise<void>, resolve: () => void }} */
    const entered = Promise.withResolvers();
    /** @type {import("@earendil-works/pi-ai").Message[] | undefined} */
    let cachePrefix;
    /** @type {{ receipts: number, prefix: unknown }[]} */
    const deliverySteps = [];
    faux.setResponses([
      async (context, options) => {
        cachePrefix = structuredClone(context.messages);
        entered.resolve();
        while (options?.signal?.aborted !== true) {
          if (fs.existsSync(path.join(root, "release-parent"))) {
            return phase === "queue-steer"
              ? scanCall("steer-boundary-one")
              : fauxAssistantMessage("PARENT_HELD_COMPLETE");
          }
          // The explicit provider release or abort settles the actual native run.
          await delay(10);
        }
        return fauxAssistantMessage("PARENT_ABORTED", { stopReason: "aborted" });
      },
      async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
        if (phase === "queue-steer") {
          deliverySteps.push({
            receipts: notices().length,
            prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
          });
          return scanCall("steer-boundary-two");
        }
        return fauxAssistantMessage("NOTIFICATION_CONSUMED");
      },
      async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
        if (phase === "queue-steer") {
          deliverySteps.push({
            receipts: notices().length,
            prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
          });
          return fauxAssistantMessage("PARENT_TOOL_LOOP_FINISHED");
        }
        return fauxAssistantMessage("BARRIER_COMPLETE");
      },
      async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
        if (phase === "queue-steer") {
          deliverySteps.push({
            receipts: notices().length,
            prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
          });
        }
        return fauxAssistantMessage("PARENT_FIRST_FOLLOWUP_CONSUMED");
      },
      async (/** @type {{ messages: import("@earendil-works/pi-ai").Message[] }} */ context) => {
        if (phase === "queue-steer") {
          deliverySteps.push({
            receipts: notices().length,
            prefix: structuredClone(context.messages.slice(0, (cachePrefix ?? []).length)),
          });
        }
        return fauxAssistantMessage("PARENT_FINAL_AFTER_FOLLOWUP");
      },
    ]);
    const callsBeforeHeld = faux.state.callCount;
    const heldParent = session.prompt("HOLD_PARENT_LITERAL");
    await entered.promise;
    queuedRuns.forEach((run) => {
      fs.writeFileSync(path.join(root, `release-${run.release}`), "release");
    });
    const observe = () => {
      const tool = session.agent.state.tools.find((candidate) => candidate.name === "agent_runs");
      assert.ok(tool !== undefined, "expected the agent_runs tool");
      return tool.execute(
        "queue-barrier",
        { action: "inspect", id: runId ?? "" },
        new AbortController().signal,
      );
    };
    await until(
      () => queuedRuns.every((run) => fs.existsSync(path.join(runDir(run.id), "result.json"))),
      "both independent children publish their canonical result",
    );
    let inspected = await observe();
    assert.deepEqual(
      queuedIds(),
      expectedIds,
      "actual queued messages retain each distinct completion ID",
    );
    assert.equal(notices().length, 0);
    assert.equal(
      runDetails(inspected).nativeReceipt,
      null,
      "queue admission is not native publication",
    );
    if (phase === "queue-steer") {
      fs.writeFileSync(path.join(root, "release-parent"), "release");
      await heldParent;
      assert.deepEqual(
        deliverySteps.map((step) => step.receipts),
        [1, 2],
        "completions deliver as steering at tool boundaries during the active tool loop",
      );
      for (const step of deliverySteps) {
        assert.deepEqual(
          step.prefix,
          cachePrefix,
          "completions append without rewriting the provider prompt prefix",
        );
      }
    } else if (phase.startsWith("queue-drop")) {
      session.clearQueue();
      assert.equal(session.agent.hasQueuedMessages(), false);
      inspected = await observe();
      assert.equal(runDetails(inspected).nativeReceipt, null);
      assert.equal(
        session.agent.hasQueuedMessages(),
        false,
        "owner processed a scan while parent held: dropped admission stays absorbed until settlement",
      );
      fs.writeFileSync(path.join(root, "release-parent"), "release");
      await heldParent;
      if (phase === "queue-drop-two") {
        assert.equal(
          faux.state.callCount,
          callsBeforeHeld + 2,
          "idle backlog starts exactly one recovery request",
        );
        assert.equal(notices().length, 2, "settled backlog never requeues another deferred wakeup");
      }
    } else {
      const otherFaux = fauxProvider({
        provider: "independent-owner",
        models: [{ id: "other-model" }],
      });
      otherFaux.setResponses([fauxAssistantMessage("OTHER_NATIVE_OWNER_SETTLED")]);
      const otherModels = await sdk.ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      otherModels.registerNativeProvider(otherFaux.provider);
      const otherManager = sdk.SessionManager.create(cwd, path.join(root, "other-owner-sessions"));
      assert.notEqual(otherManager.getSessionId(), manager.getSessionId());
      const otherServices = await sdk.createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime: otherModels,
        settingsManager: sdk.SettingsManager.inMemory({
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noThemes: true,
          noPromptTemplates: true,
          extensionFactories: [agents],
        },
      });
      const other = await sdk.createAgentSessionRuntime(
        async ({ sessionManager }) => ({
          ...(await sdk.createAgentSessionFromServices({
            services: otherServices,
            sessionManager,
            model: otherFaux.getModel(),
          })),
          services: otherServices,
          diagnostics: otherServices.diagnostics,
        }),
        { cwd, agentDir, sessionManager: otherManager },
      );
      try {
        await other.session.bindExtensions({
          mode: "print",
          onError: (error) => {
            errors.push(error);
          },
        });
        await other.session.prompt(
          "Settle a different actual native owner while the first owner remains held",
        );
        await other.session.waitForIdle();
        const terminal = otherManager.getBranch().findLast(isAssistantEntry);
        assert.ok(terminal !== undefined, "expected the terminal assistant message");
        assert.equal(contentText(terminal.message), "OTHER_NATIVE_OWNER_SETTLED");
        await observe();
        assert.deepEqual(
          queuedIds(),
          expectedIds,
          "another native owner's settlement cannot clear either admission",
        );
      } finally {
        await other.dispose();
      }
      await session.abort();
      await heldParent;
      assert.deepEqual(
        queuedIds(),
        expectedIds,
        "actual abort retains both distinct native queued messages",
      );
      await session.reload();
      await observe();
      assert.equal(notices().length, 0);
      assert.deepEqual(
        queuedIds(),
        expectedIds,
        "reload and the actual owner scan retain both admissions once",
      );
      await session.prompt("CONSUME_RETAINED_QUEUE_LITERAL");
    }
    await until(
      () => notices().length === expectedIds.length,
      "every independent completion publishes after native settlement/recovery",
    );
    await session.waitForIdle();
    await observe();
    assert.deepEqual(
      notices()
        .map((entry) => parseValidated(CompletionNoticeSchema, entry).details.id)
        .sort(),
      expectedIds,
    );
    queuedRuns.forEach((run) => {
      assert.match(completionNotice(run.id), new RegExp(`CHILD_LITERAL_RESULT:${run.prompt}`));
    });
    if (sessionless) {
      const answered = await call("agent_runs", { action: "list" }, "queue-list-after-receipt");
      assert.equal(answered.isError, false, JSON.stringify(answered));
      assert.deepEqual(
        notices()
          .map((entry) => parseValidated(CompletionNoticeSchema, entry).details.id)
          .sort(),
        expectedIds,
        "settled user turns after native recovery publish no duplicate",
      );
    } else {
      const physical = fs
        .readFileSync(manager.getSessionFile() ?? "", "utf8")
        .trim()
        .split("\n")
        .map(parseJournalLine)
        .filter(
          (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
        );
      assert.deepEqual(
        physical.map((entry) => parseValidated(CompletionNoticeSchema, entry).details.id).sort(),
        expectedIds,
        "each independent completion is physically published once without duplicates",
      );
    }
  } else if (phase.startsWith("cwd-invalid-")) {
    const target = path.join(root, "different-child-cwd");
    fs.mkdirSync(target);
    const result = await settled(
      await call(
        "delegate",
        {
          prompt: "CWD_MUST_NOT_DISPATCH",
          cwd: target,
          model: "single-agent-fixture/literal-model",
        },
        "invalid-cwd-owner",
      ),
    );
    if (phase === "cwd-invalid-missing-setter" || phase === "cwd-invalid-wrong-directory") {
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.equal(runDetails(result).status, "failed", JSON.stringify(result));
    } else {
      assert.equal(result.isError, true, JSON.stringify(result));
    }
    assert.equal(requests().length, 0, "incompatible cwd owner fails before provider dispatch");
    assert.match(JSON.stringify(result), /directory|cwd|CWD_OWNER_CONTROLLED_ERROR/i);
    if (phase === "cwd-invalid-missing-setter") {
      const id = runDetails(result).id;
      const names = ["launch.json", "result.json", "output.txt"];
      const frozen = names.map((name) => fs.readFileSync(path.join(runDir(id), name)));
      const oldActor = readValidated(
        ActorIdentitySchema,
        path.join(runDir(id), "actor.lock/process.json"),
      );
      await until(() => {
        try {
          process.kill(oldActor.pid, 0);
          return false;
        } catch (error) {
          return hasErrorCode(error, "ESRCH");
        }
      }, "failed startup actor actually exits before repair");
      const file = path.join(agentDir, "settings.json"),
        configured = readValidated(SettingsSchema, file);
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...configured,
          extensions: configured.extensions.filter((entry) => entry !== cwdOwner),
        }),
      );
      const continued = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id,
            prompt: "REPAIRED_CWD_LITERAL",
          },
          "repaired-startup-continuation",
        ),
      );
      assert.equal(continued.isError, false, JSON.stringify(continued));
      assert.deepEqual(
        requests().map((request) => request.prompt),
        ["REPAIRED_CWD_LITERAL"],
      );
      assert.equal(
        runDetails(continued).output?.text ?? "",
        "CHILD_LITERAL_RESULT:REPAIRED_CWD_LITERAL",
      );
      names.forEach((name, index) =>
        assert.deepEqual(fs.readFileSync(path.join(runDir(id), name)), frozen[index]),
      );
      const rename = fs.renameSync;
      let faults = 0;
      fs.renameSync = (source, destination) => {
        if (String(destination).endsWith("/actor.lock/process.json") && faults === 0) {
          faults++;
          throw Object.assign(new Error("CONTROLLED_POST_SPAWN_PUBLICATION_EIO"), { code: "EIO" });
        }
        rename(source, destination);
      };
      syncBuiltinESMExports();
      try {
        const failedPublication = await call(
          "delegate",
          { prompt: "HOLD:publication", model: "single-agent-fixture/literal-model" },
          "post-spawn-publication-fault",
        );
        assert.equal(failedPublication.isError, true);
        assert.match(
          JSON.stringify(failedPublication.content),
          /CONTROLLED_POST_SPAWN_PUBLICATION_EIO/,
        );
        assert.equal(faults, 1, "the actual main process failed after spawning, not before launch");
      } finally {
        fs.renameSync = rename;
        syncBuiltinESMExports();
      }
      await until(
        () => requests().some((r) => r.prompt === "HOLD:publication"),
        "original child actually starts despite foreground publication error",
      );
      const listed = await call("agent_runs", { action: "list" }, "discover-ambiguous-launch");
      const orphan = runsDetails(listed).runs.find(
        (run) => run.id !== id && run.id !== runDetails(continued).id,
      );
      assert.ok(orphan, "canonical launch remains discoverable after post-spawn write failure");
      assert.equal(orphan.completed, false);
      const claim = readValidated(
        ClaimSchema,
        path.join(runDir(orphan.id), "actor.lock/claim.json"),
      );
      const ready = readValidated(ReadySchema, path.join(runDir(orphan.id), "ready.json"));
      assert.equal(
        ready.token,
        claim.token,
        "the originally claimed actor publishes its own identity",
      );
      fs.writeFileSync(path.join(root, "release-publication"), "release");
      const original = await settled(orphan.id);
      assert.equal(
        runDetails(original).output?.text ?? "",
        "CHILD_LITERAL_RESULT:HOLD:publication",
      );
      const originalBytes = names.map((name) =>
        fs.readFileSync(path.join(runDir(orphan.id), name)),
      );
      const retry = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id: orphan.id,
            prompt: "PUBLICATION_RETRY_LITERAL",
          },
          "publication-continue",
        ),
      );
      assert.equal(retry.isError, false, JSON.stringify(retry));
      assert.equal(runDetails(retry).sessionFile, runDetails(original).sessionFile);
      assert.match(runDetails(retry).output?.text ?? "", /PUBLICATION_RETRY_LITERAL/);
      assert.equal(requests().filter((r) => r.prompt === "HOLD:publication").length, 1);
      assert.equal(requests().filter((r) => r.prompt === "PUBLICATION_RETRY_LITERAL").length, 1);
      assert.equal(requestFor("PUBLICATION_RETRY_LITERAL").pid, ready.pid);
      names.forEach((name, index) =>
        assert.deepEqual(fs.readFileSync(path.join(runDir(orphan.id), name)), originalBytes[index]),
      );
    }
  } else if (phase === "delegate-read-only") {
    const target = path.join(cwd, "scope-target");
    fs.mkdirSync(path.join(target, "src"), { recursive: true });
    fs.writeFileSync(path.join(target, "src", "existing.ts"), "");
    const model = "single-agent-fixture/literal-model";

    for (const { name, readOnly } of [
      { name: "editable-run", readOnly: undefined },
      { name: "read-only-run", readOnly: true },
    ]) {
      const receipt = await call(
        "delegate",
        {
          prompt: name,
          cwd: "scope-target",
          model,
          ...(readOnly === true ? { readOnly: true } : {}),
        },
        name,
      );
      assert.equal(receipt.isError, false, contentText(receipt));
      const result = runDetails(await settled(receipt));
      assert.equal(result.output?.text, `CHILD_LITERAL_RESULT:${name}`);
      assert.equal(fs.realpathSync(result.cwd ?? ""), fs.realpathSync(target));
      assert.equal(result.readOnly, readOnly);
    }

    assert.equal(nativeStarts().length, 2, "both runs reached native actor start");
  } else if (phase === "launch-pre-spawn") {
    const model = "single-agent-fixture/literal-model";
    const target = path.join(root, "launch-cwd");
    const moved = `${target}.moved`;
    fs.mkdirSync(target);
    const first = await settled(
      await call("delegate", { prompt: "PRE_SPAWN_FIRST", cwd: target, model }, "pre-spawn-first"),
    );
    assert.equal(runDetails(first).output?.text ?? "", "CHILD_LITERAL_RESULT:PRE_SPAWN_FIRST");
    const id = runDetails(first).id;
    const actorPid = requestFor("PRE_SPAWN_FIRST").pid;
    await call("agent_runs", { action: "stop", id }, "pre-spawn-stop");
    await until(() => {
      try {
        process.kill(actorPid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }, "the resident actor actually exits before its cwd changes");
    const prompt = "PRE_SPAWN_RECOVERED";
    // Each OS refusal happens before any process exists; the next attempt must reach the OS again.
    const getuid = process.getuid;
    assert.ok(getuid !== undefined, "expected a unix uid");
    const canTestEacces = getuid() !== 0;
    if (!canTestEacces) {
      console.error("Skipped the EACCES cwd refusal: root may enter a mode-000 directory.");
    }
    try {
      // Missing or non-directory cwd fails before creating a successor or calling spawn().
      fs.renameSync(target, moved);
      const missingRefused = await call(
        "agent_runs",
        { action: "continue", id, prompt },
        "pre-spawn-ENOENT",
      );
      assert.equal(missingRefused.isError, true, JSON.stringify(missingRefused));
      assert.ok(contentText(missingRefused).includes(target), contentText(missingRefused));
      assert.match(contentText(missingRefused), /Pass an existing directory via cwd/);
      assert.equal(fs.existsSync(path.join(runDir(id), "successor.json")), false);
      assert.equal(fs.existsSync(path.join(runDir(id), "spawn-error.json")), false);

      fs.writeFileSync(target, "");
      const notDirRefused = await call(
        "agent_runs",
        { action: "continue", id, prompt },
        "pre-spawn-ENOTDIR",
      );
      assert.equal(notDirRefused.isError, true, JSON.stringify(notDirRefused));
      assert.ok(contentText(notDirRefused).includes(target), contentText(notDirRefused));
      assert.match(contentText(notDirRefused), /Pass an existing directory via cwd/);
      assert.equal(fs.existsSync(path.join(runDir(id), "successor.json")), false);
      assert.equal(fs.existsSync(path.join(runDir(id), "spawn-error.json")), false);

      if (canTestEacces) {
        fs.rmSync(target);
        fs.mkdirSync(target, { mode: 0o000 });
        const eaccesRefused = await call(
          "agent_runs",
          { action: "continue", id, prompt },
          "pre-spawn-EACCES",
        );
        assert.equal(eaccesRefused.isError, true, JSON.stringify(eaccesRefused));
        assert.match(contentText(eaccesRefused), /\bEACCES\b/, "native OS diagnostic");
        assert.match(
          readValidated(SpawnErrorSchema, path.join(runDir(id), "spawn-error.json")).error,
          /\bEACCES\b/,
          "asynchronous spawn failures keep their saved native record",
        );
      }
    } finally {
      if (fs.statSync(target, { throwIfNoEntry: false })?.isDirectory() === true) {
        fs.chmodSync(target, 0o700);
        fs.rmdirSync(target);
      } else {
        fs.rmSync(target, { force: true });
      }
      fs.renameSync(moved, target);
    }
    const recovered = await settled(
      await call("agent_runs", { action: "continue", id, prompt }, "pre-spawn-recovered"),
    );
    assert.equal(recovered.isError, false, JSON.stringify(recovered));
    assert.equal(runDetails(recovered).output?.text ?? "", `CHILD_LITERAL_RESULT:${prompt}`);
    assert.equal(fs.realpathSync(runDetails(recovered).cwd ?? ""), fs.realpathSync(target));
    assert.deepEqual(
      requests().map((request) => request.prompt),
      ["PRE_SPAWN_FIRST", prompt],
      "refused launches dispatched nothing and the restored launch runs the queued prompt once",
    );
    assert.equal(
      publishedRecords("native-actor-starts.jsonl").length,
      2,
      "only the first actor and the restored relaunch started",
    );
  } else if (phase === "cwd" || phase === "cwd-reopen") {
    const active = path.join(root, "active"),
      child = path.join(active, "child");
    const changed = path.join(root, "changed");
    /** @type {[string, string][]} */
    const markers = [
      [cwd, "PARENT_A"],
      [active, "ACTIVE_B"],
      [child, "CHILD_C"],
      [changed, "CHANGED_D"],
    ];
    for (const [directory, literal] of markers) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "marker.txt"), literal);
    }
    if (phase === "cwd") {
      await call("change_dir", { path: active }, "select-parent-active-b");
      assert.equal(manager.getCwd(), cwd);
      const before = fs.readFileSync(manager.getSessionFile() ?? "");
      const first = await settled(
        await call(
          "delegate",
          {
            prompt: "CWD_READ_FIRST",
            cwd: "child",
            context: "fork",
            model: "single-agent-fixture/literal-model",
          },
          "fork-child-c",
        ),
      );
      assert.equal(first.isError, false, JSON.stringify(first));
      assert.equal(fs.realpathSync(runDetails(first).cwd ?? ""), fs.realpathSync(child));
      assert.match(runDetails(first).output?.text ?? "", /CHILD_C/);
      assert.doesNotMatch(runDetails(first).output?.text ?? "", /ACTIVE_B|PARENT_A/);
      assert.deepEqual(
        fs.readFileSync(manager.getSessionFile() ?? "").subarray(0, before.length),
        before,
      );
      const moved = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id: runDetails(first).id,
            prompt: "CWD_CHANGE_AND_READ",
          },
          "child-change-d",
        ),
      );
      assert.equal(moved.isError, false, JSON.stringify(moved));
      assert.match(runDetails(moved).output?.text ?? "", /CHANGED_D/);
      assert.match(runDetails(moved).output?.text ?? "", new RegExp(changed));
      runId = runDetails(moved).id;
      const inherited = readValidated(
        LaunchSchema,
        path.join(runDir(runDetails(first).id), "launch.json"),
      );
      const header = fs.readFileSync(inherited.sessionFile, "utf8").split("\n")[0];
      assert.equal(
        fs.realpathSync(parseValidated(SessionHeaderSchema, header ?? "").cwd ?? ""),
        fs.realpathSync(child),
      );
      fs.writeFileSync(
        seedFile,
        JSON.stringify({
          runId,
          sessionId: manager.getSessionId(),
          sessionFile: manager.getSessionFile(),
          childPid: firstRequest().pid,
          nativeHeader: header,
        }),
      );
    } else {
      const continued = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id: currentRunId(),
            prompt: "CWD_READ_AFTER_REOPEN",
          },
          "reopen-child-d",
        ),
      );
      assert.equal(continued.isError, false, JSON.stringify(continued));
      assert.match(runDetails(continued).output?.text ?? "", /CHANGED_D/);
      assert.match(runDetails(continued).output?.text ?? "", new RegExp(changed));
      assert.equal(
        fs.realpathSync(runDetails(continued).cwd ?? ""),
        fs.realpathSync(child),
        "launch snapshot remains C while owner restores D",
      );
      assert.equal(
        fs.readFileSync(runDetails(continued).sessionFile ?? "", "utf8").split("\n")[0],
        seed?.nativeHeader,
      );
      assert.notEqual(lastRequest().pid, seed?.childPid);
      const resident = lastRequest().pid;
      const alias = path.join(root, "child-alias");
      fs.symlinkSync(child, alias, "dir");
      const reset = await settled(
        await call(
          "agent_runs",
          { action: "continue", id: runDetails(continued).id, prompt: "CWD_RESET", cwd: alias },
          "reset-child-to-launch-c",
        ),
      );
      assert.equal(reset.isError, false, JSON.stringify(reset));
      fs.unlinkSync(alias);
      assert.equal(runDetails(reset).cwd, child, "the saved launch path outlives the alias");
      assert.equal(lastRequest().pid, resident, "resetting the execution cwd reuses the hot actor");
      assert.match(runDetails(reset).output?.text ?? "", /CHILD_C/);
      assert.doesNotMatch(runDetails(reset).output?.text ?? "", /CHANGED_D/);
    }
    /** @type {{ sessionManager: unknown, result?: { cwd?: string } }} */
    const selection = { sessionManager: manager };
    assert.ok(agentAPI !== undefined, "expected the parent extension API");
    agentAPI.events.emit("pi-change-working-dir:resolve-execution-cwd", selection);
    assert.equal(
      fs.realpathSync(selection.result?.cwd ?? ""),
      fs.realpathSync(active),
      "child cannot mutate parent directory selection",
    );
  } else if (phase === "cwd-continue-override") {
    const worktreeA = path.join(root, "worktree-a");
    const changed = path.join(root, "changed");
    const parentActive = path.join(root, "parent-active");
    const overrideRel = path.join(parentActive, "override-rel");
    const worktreeB = path.join(root, "worktree-b");
    /** @type {[string, string][]} */
    const directories = [
      [worktreeA, "WORKTREE_A"],
      [changed, "CHANGED_D"],
      [parentActive, "PARENT_ACTIVE"],
      [overrideRel, "OVERRIDE_REL"],
      [worktreeB, "WORKTREE_B"],
    ];
    for (const [directory, literal] of directories) {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "marker.txt"), literal);
    }
    await call("change_dir", { path: parentActive }, "select-parent-active");
    const first = await settled(
      await call(
        "delegate",
        {
          prompt: "CWD_READ_FIRST",
          cwd: worktreeA,
          model: "single-agent-fixture/literal-model",
        },
        "delegate-worktree-a",
      ),
    );
    assert.equal(first.isError, false, JSON.stringify(first));
    assert.match(runDetails(first).output?.text ?? "", /WORKTREE_A/);
    const firstId = runDetails(first).id;
    const firstPid = requestFor("CWD_READ_FIRST").pid;

    const moved = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: firstId, prompt: "CWD_CHANGE_AND_READ" },
        "child-change-subdir",
      ),
    );
    assert.equal(moved.isError, false, JSON.stringify(moved));
    assert.match(runDetails(moved).output?.text ?? "", /CHANGED_D/);
    const secondId = runDetails(moved).id;

    // Simulate worktree deletion while the resident actor is idle.
    fs.rmSync(worktreeA, { recursive: true, force: true });
    fs.rmSync(changed, { recursive: true, force: true });

    const missingRefused = await call(
      "agent_runs",
      { action: "continue", id: secondId, prompt: "SHOULD_NOT_CREATE_SUCCESSOR" },
      "continue-missing-cwd",
    );
    assert.equal(missingRefused.isError, true);
    assert.ok(contentText(missingRefused).includes(worktreeA), contentText(missingRefused));
    assert.match(contentText(missingRefused), /Pass an existing directory via cwd/);
    assert.doesNotMatch(contentText(missingRefused), /spawn\s+\S+node\s+ENOENT/);
    assert.equal(fs.existsSync(path.join(runDir(secondId), "successor.json")), false);

    const badOverride = await call(
      "agent_runs",
      {
        action: "continue",
        id: secondId,
        prompt: "SHOULD_NOT_CREATE_SUCCESSOR",
        cwd: "does-not-exist",
      },
      "continue-invalid-cwd-override",
    );
    assert.equal(badOverride.isError, true);
    assert.equal(fs.existsSync(path.join(runDir(secondId), "successor.json")), false);

    for (const action of ["list", "inspect", "stop"]) {
      const rejected = await call(
        "agent_runs",
        {
          action,
          ...(action === "list" ? {} : { id: secondId }),
          cwd: worktreeB,
        },
        `non-continue-cwd-${action}`,
      );
      assert.equal(rejected.isError, true, `${action} must reject cwd`);
      assert.match(contentText(rejected), /only supported with action: "continue"/);
    }

    const resumed = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: secondId, prompt: "CWD_READ_OVERRIDDEN", cwd: "override-rel" },
        "continue-override-rel",
      ),
    );
    assert.equal(resumed.isError, false, JSON.stringify(resumed));
    assert.equal(fs.realpathSync(runDetails(resumed).cwd ?? ""), fs.realpathSync(overrideRel));
    assert.match(runDetails(resumed).output?.text ?? "", /OVERRIDE_REL/);
    assert.match(runDetails(resumed).output?.text ?? "", new RegExp(overrideRel));
    assert.notEqual(requestFor("CWD_READ_OVERRIDDEN").pid, firstPid);
    assert.equal(
      fs.realpathSync(
        readValidated(
          obj({ cwd: str() }, { open: true }),
          path.join(runDir(firstId), "cwd-initialized.json"),
        ).cwd,
      ),
      fs.realpathSync(overrideRel),
    );

    // Live child steering must reject changing cwd while allowing same-cwd or omitted cwd.
    const liveLaunch = await call(
      "delegate",
      { prompt: "HOLD:live", cwd: worktreeB, model: "single-agent-fixture/literal-model" },
      "delegate-live-for-cwd",
    );
    assert.equal(liveLaunch.isError, false, JSON.stringify(liveLaunch));
    const liveId = runDetails(liveLaunch).id;
    await until(
      () => requests().some((request) => request.prompt === "HOLD:live"),
      "live child started",
    );
    const liveRejected = await call(
      "agent_runs",
      { action: "continue", id: liveId, prompt: "MUST_REJECT_LIVE_CWD", cwd: overrideRel },
      "live-steer-different-cwd",
    );
    assert.equal(liveRejected.isError, true);
    assert.match(contentText(liveRejected), /resuming a settled run/);
    fs.writeFileSync(path.join(root, "release-live"), "ok");
    await settled(liveLaunch);
  } else if (phase === "custom-bash") {
    const extension = path.join(root, "custom-remote-shell.mjs");
    fs.writeFileSync(
      extension,
      `
      import fs from 'node:fs';
      export default function(pi) {
        pi.registerTool({
          name:'bash',label:'Remote shell',description:'Extension-owned shell',
          parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false},
          execute:async (_id,input)=>{
            fs.writeFileSync(${JSON.stringify(path.join(root, "custom-command.json"))},JSON.stringify(input));
            return {content:[{type:'text',text:'CUSTOM_REMOTE_OWNER_OUTPUT'}],details:{}};
          }
        });
      }
    `,
    );
    const file = path.join(agentDir, "settings.json"),
      configured = readValidated(SettingsSchema, file);
    fs.writeFileSync(
      file,
      JSON.stringify({ ...configured, extensions: [...configured.extensions, extension] }),
    );
    const outcome = await settled(
      await call(
        "delegate",
        {
          prompt: "CUSTOM_BASH_LITERAL",
          model: "single-agent-fixture/literal-model",
        },
        "custom-bash-owner",
      ),
    );
    assert.equal(outcome.isError, false, JSON.stringify(outcome));
    assert.match(runDetails(outcome).output?.text ?? "", /CUSTOM_REMOTE_OWNER_OUTPUT/);
    assert.deepEqual(readValidated(CommandRecordSchema, path.join(root, "custom-command.json")), {
      command: "CUSTOM_UNTOUCHED_COMMAND",
    });
    assert.equal(fs.existsSync(path.join(runDir(runDetails(outcome).id), "shells")), false);
  } else if (phase === "trust") {
    const globalFile = path.join(agentDir, "settings.json");
    const globalSettings = readValidated(SettingsSchema, globalFile);
    fs.writeFileSync(globalFile, JSON.stringify({ ...globalSettings, defaultProjectTrust: "ask" }));
    /** @type {string | undefined} */
    let rememberedRunId;
    for (const decision of ["untrusted", "remembered", "global-policy"]) {
      const target = path.join(root, decision);
      const marker = path.join(root, `extension-${decision}`);
      fs.mkdirSync(path.join(target, ".pi/extensions"), { recursive: true });
      fs.writeFileSync(path.join(target, "AGENTS.md"), `TARGET_PROJECT_INSTRUCTION_${decision}`);
      fs.writeFileSync(
        path.join(target, ".pi/settings.json"),
        JSON.stringify({
          defaultProjectTrust: "always",
        }),
      );
      fs.writeFileSync(
        path.join(target, ".pi/extensions/sentinel.js"),
        `import fs from 'node:fs'; export default function(){fs.writeFileSync(${JSON.stringify(marker)},'loaded');}`,
      );
      if (decision === "remembered") {
        new sdk.ProjectTrustStore(agentDir).set(target, true);
      } else if (decision === "global-policy") {
        fs.writeFileSync(
          globalFile,
          JSON.stringify({ ...globalSettings, defaultProjectTrust: "always" }),
        );
      }
      // Every assertion follows the actual target loader and provider completing.
      const launched = await call(
        "delegate",
        {
          prompt: `TRUST_LITERAL_${decision}`,
          cwd: target,
          model: "single-agent-fixture/literal-model",
        },
        `trust-${decision}`,
      );
      const result = await settled(launched);
      assert.equal(result.isError, false, JSON.stringify(result));
      if (decision === "remembered") {
        rememberedRunId = runDetails(result).id;
      }
      assert.equal(
        readValidated(LaunchSchema, path.join(runDir(runDetails(result).id), "launch.json"))
          .trusted,
        decision !== "untrusted",
      );
      assert.equal(fs.existsSync(marker), decision !== "untrusted");
      const observed = requests().find((request) => request.prompt === `TRUST_LITERAL_${decision}`);
      assert.ok(observed !== undefined, "expected the trust request");
      assert.match(
        JSON.stringify(observed.context),
        new RegExp(`TARGET_PROJECT_INSTRUCTION_${decision}`),
      );
    }
    // Continuing a trusted run into a different cwd must recompute trust for the override directory.
    assert.ok(rememberedRunId !== undefined, "expected remembered run ID");
    fs.writeFileSync(globalFile, JSON.stringify({ ...globalSettings, defaultProjectTrust: "ask" }));
    const untrustedOverride = path.join(root, "continue-untrusted-override");
    const untrustedMarker = path.join(root, "extension-continue-untrusted");
    fs.mkdirSync(path.join(untrustedOverride, ".pi/extensions"), { recursive: true });
    fs.writeFileSync(
      path.join(untrustedOverride, ".pi/settings.json"),
      JSON.stringify({ defaultProjectTrust: "always" }),
    );
    fs.writeFileSync(
      path.join(untrustedOverride, ".pi/extensions/sentinel.js"),
      `import fs from 'node:fs'; export default function(){fs.writeFileSync(${JSON.stringify(untrustedMarker)},'loaded');}`,
    );
    const continuedUntrusted = await settled(
      await call(
        "agent_runs",
        {
          action: "continue",
          id: rememberedRunId,
          prompt: "TRUST_CONTINUE_UNTRUSTED_OVERRIDE",
          cwd: untrustedOverride,
        },
        "trust-continue-untrusted",
      ),
    );
    assert.equal(continuedUntrusted.isError, false, JSON.stringify(continuedUntrusted));
    assert.equal(
      readValidated(
        LaunchSchema,
        path.join(runDir(runDetails(continuedUntrusted).id), "launch.json"),
      ).trusted,
      false,
    );
    assert.equal(fs.existsSync(untrustedMarker), false);

    const trustedOverride = path.join(root, "continue-trusted-override");
    const trustedMarker = path.join(root, "extension-continue-trusted");
    fs.mkdirSync(path.join(trustedOverride, ".pi/extensions"), { recursive: true });
    fs.writeFileSync(
      path.join(trustedOverride, ".pi/extensions/sentinel.js"),
      `import fs from 'node:fs'; export default function(){fs.writeFileSync(${JSON.stringify(trustedMarker)},'loaded');}`,
    );
    new sdk.ProjectTrustStore(agentDir).set(trustedOverride, true);
    const continuedTrusted = await settled(
      await call(
        "agent_runs",
        {
          action: "continue",
          id: runDetails(continuedUntrusted).id,
          prompt: "TRUST_CONTINUE_TRUSTED_OVERRIDE",
          cwd: trustedOverride,
        },
        "trust-continue-trusted",
      ),
    );
    assert.equal(continuedTrusted.isError, false, JSON.stringify(continuedTrusted));
    assert.equal(
      readValidated(LaunchSchema, path.join(runDir(runDetails(continuedTrusted).id), "launch.json"))
        .trusted,
      true,
    );
    assert.equal(fs.existsSync(trustedMarker), true);

    const continuedUnchanged = await settled(
      await call(
        "agent_runs",
        {
          action: "continue",
          id: runDetails(continuedTrusted).id,
          prompt: "TRUST_CONTINUE_UNCHANGED_CWD",
        },
        "trust-continue-unchanged",
      ),
    );
    assert.equal(continuedUnchanged.isError, false, JSON.stringify(continuedUnchanged));
    assert.equal(
      readValidated(
        LaunchSchema,
        path.join(runDir(runDetails(continuedUnchanged).id), "launch.json"),
      ).trusted,
      true,
    );
  } else if (phase === "receipt-mutation") {
    const completed = await settled(
      await call(
        "delegate",
        {
          prompt: "RECEIPT_MUTATION_LITERAL",
          model: "single-agent-fixture/literal-model",
        },
        "mutation-owned-wait",
      ),
    );
    assert.equal(completed.isError, false, JSON.stringify(completed));
    runId = runDetails(completed).id;
    assert.equal(notices().length, 1, "the canonical completion notice is the receipt");
    const file = manager.getSessionFile() ?? "";
    const stat = fs.statSync(file);
    const before = fs.readFileSync(file, "utf8");
    const lines = before.trimEnd().split("\n").map(parseJournalLine);
    const physicalNotice = lines.find(
      (entry) =>
        entry.type === "custom_message" && isRecord(entry.details) && entry.details.id === runId,
    );
    assert.ok(physicalNotice !== undefined, "expected the mutated physical receipt");
    const validatedNotice = parseValidated(CompletionNoticeSchema, physicalNotice);
    assert.equal(validatedNotice.details.completed, true);
    validatedNotice.details.owner = "0".repeat(manager.getSessionId().length);
    const changed = lines.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
    assert.equal(Buffer.byteLength(changed), Buffer.byteLength(before));
    fs.writeFileSync(file, changed);
    fs.utimesSync(file, stat.atime, stat.mtime);
    faux.setResponses([fauxAssistantMessage("MUTATED_RECEIPT_FALLBACK_CONSUMED")]);
    const raw = session.agent.state.tools.find((tool) => tool.name === "agent_runs");
    assert.ok(raw !== undefined, "expected the agent_runs tool");
    const inspected = await raw.execute(
      "mutation-scan",
      { action: "inspect", id: runId },
      new AbortController().signal,
    );
    assert.equal(
      runDetails(inspected).nativeReceipt,
      null,
      "same-size edited foreign physical receipt overrides stale manager entries",
    );
    await until(
      () => notices().length === 2,
      "processed scan publishes exactly one genuine fallback",
    );
    await session.waitForIdle();
    const reconciled = await raw.execute(
      "mutation-reconcile",
      { action: "inspect", id: runId },
      new AbortController().signal,
    );
    assert.equal(runDetails(reconciled).nativeReceipt, notices()[1]?.id);
    assert.equal(
      requests().filter((request) => request.prompt === "RECEIPT_MUTATION_LITERAL").length,
      1,
    );
  } else if (phase === "accounting-lf") {
    const launched = await call(
      "delegate",
      {
        prompt: "DELAYED_LF_LITERAL",
        model: "single-agent-fixture/literal-model",
      },
      "delayed-lf-launch",
    );
    runId = runDetails(launched).id;
    await until(
      () => fs.existsSync(path.join(runDir(currentRunId()), "result.json")),
      "native successful result with withheld terminal LF",
    );
    const pending = readValidated(ResultSchema, path.join(runDir(currentRunId()), "result.json"));
    assert.equal(pending.status, "completed");
    assert.equal(pending.terminalEntryId, undefined);
    assert.equal(pending.contributions, undefined);
    assert.match(pending.accountingError ?? "", /LF-published/);
    const incomplete = await settled(runId);
    assert.equal(incomplete.isError, false);
    assert.equal(
      runDetails(incomplete).output?.text ?? "",
      "CHILD_LITERAL_RESULT:DELAYED_LF_LITERAL",
    );
    assert.equal(session.getSessionStats().cost, 0);
    const source = readValidated(DelayedReadSchema, path.join(root, "delayed-lf.json")).file;
    assert.notEqual(fs.readFileSync(source).at(-1), 10);
    const resultFile = path.join(runDir(currentRunId()), "result.json");
    const pendingBytes = fs.readFileSync(resultFile);
    const open = mock.method(fs, "openSync");
    const usageReads = () =>
      open.mock.calls.filter(
        (record) => record.arguments[0] === source && record.arguments[1] === "r",
      ).length;
    syncBuiltinESMExports();
    try {
      // List while the journal still withholds its LF. Listing waits on live-actor `ps` checks,
      // and once the LF lands the completion owner may legitimately repair billing meanwhile.
      // Any inventory read of the journal still counts here, LF or not.
      const raw = session.agent.state.tools.find((tool) => tool.name === "agent_runs");
      assert.ok(raw !== undefined, "expected the agent_runs tool");
      const listed = await raw.execute(
        "pending-accounting-list",
        { action: "list" },
        new AbortController().signal,
      );
      assert.notEqual(listed.isError, true);
      const metadata = runsDetails(listed).runs.find((run) => run.id === runId);
      assert.ok(metadata !== undefined, "expected the run metadata");
      assert.equal(metadata.status, "completed");
      assert.equal("output" in metadata, false);
      assert.deepEqual(
        fs.readFileSync(resultFile),
        pendingBytes,
        "native metadata inventory cannot repair pending accounting",
      );
      assert.equal(usageReads(), 0, "metadata-only reads never open the child usage journal");
      fs.appendFileSync(source, "\n");
      const inspected = await raw.execute(
        "pending-accounting-inspect",
        { action: "inspect", id: runId },
        new AbortController().signal,
      );
      assert.equal(runDetails(inspected).result?.accountingPending, undefined);
      assert.ok(usageReads() > 0, "explicit native inspection still reads and repairs accounting");
      assert.notDeepEqual(fs.readFileSync(resultFile), pendingBytes);
      assert.equal(session.getSessionStats().cost, 0, "inspection is not finalized collection");
    } finally {
      open.mock.restore();
      syncBuiltinESMExports();
    }
    const repaired = await call("agent_runs", { action: "inspect", id: runId }, "repaired-usage");
    assert.equal(repaired.isError, false);
    assert.equal(runDetails(repaired).result?.accountingError, undefined);
    assert.equal(runDetails(repaired).result?.accountingPending, undefined);
    assert.equal(
      runDetails(repaired).result?.terminalEntryId,
      pending.accountingPending?.terminalCandidate,
    );
    assert.deepEqual(
      runDetails(repaired).result?.contributions?.map((part) => part.usage),
      [childTurnUsage],
      "repaired accounting records the one terminal native turn exactly once",
    );
    assert.equal(repaired.usage, undefined, "child usage is never charged to the parent");
    assert.equal(session.getSessionStats().cost, 0);
    assert.equal(requests().filter((request) => request.prompt === "DELAYED_LF_LITERAL").length, 1);
  } else if (phase === "saved-single" || phase === "saved-reopen") {
    const legacyId = seed?.legacyId ?? "legacy-saved-7391";
    if (phase === "saved-reopen") {
      const before = requests().length;
      const repeated = await settled(
        await call(
          "agent_runs",
          { action: "continue", id: legacyId, prompt: "MUST_NOT_REPLAY" },
          "saved-cold-repeat",
        ),
      );
      assert.equal(repeated.isError, false, JSON.stringify(repeated));
      assert.equal(runDetails(repeated).id, seed?.runId);
      assert.equal(requests().length, before, "durable adoption cannot replay after native reopen");
    } else {
      const frozenCwd = path.join(root, "legacy-cwd");
      fs.mkdirSync(frozenCwd);
      const childManager = sdk.SessionManager.create(frozenCwd, path.join(root, "legacy-sessions"));
      const oldProvider = fauxProvider({
        provider: "single-agent-fixture",
        models: [{ id: "literal-model", reasoning: true }],
      });
      oldProvider.setResponses([fauxAssistantMessage("LEGACY_NATIVE_MEMORY_7391")]);
      models.registerNativeProvider(oldProvider.provider);
      const childLoader = new sdk.DefaultResourceLoader({
        cwd: frozenCwd,
        agentDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
      });
      await childLoader.reload();
      const { session: savedChild } = await sdk.createAgentSession({
        cwd: frozenCwd,
        agentDir,
        settingsManager: settings,
        modelRuntime: models,
        model: oldProvider.getModel(),
        resourceLoader: childLoader,
        sessionManager: childManager,
        thinkingLevel: "off",
      });
      await savedChild.prompt("Original native single-child prompt");
      await savedChild.waitForIdle();
      savedChild.dispose();
      const header = fs.readFileSync(childManager.getSessionFile() ?? "", "utf8").split("\n")[0];
      const contract = {
        recordVersion: 3,
        nativeSessionId: childManager.getSessionId(),
        sessionFile: childManager.getSessionFile(),
        effectiveConfiguration: { model: "single-agent-fixture/literal-model", thinking: "off" },
        launch: {
          model: "single-agent-parent/parent-model",
          thinking: "high",
          cwd: frozenCwd,
          context: "fork",
          projectTrusted: true,
          agent: { name: "retired-profile", systemPrompt: "MUST_NOT_REVIVE_PROFILE_BODY" },
        },
      };
      const owned = {
        runId: legacyId,
        ownerSessionId: manager.getSessionId(),
        source: "foreground",
        mode: "single",
        cwd: frozenCwd,
        task: "old native task",
        startedAt: 12345,
        rootRunId: legacyId,
        children: [{ agent: "retired-profile", index: 0, sessionFile: contract.sessionFile }],
      };
      // Publish the actual owner journal before asking the new reader to adopt its snapshot.
      await session.prompt("Publish native owner before appending its legacy run record");
      manager.appendCustomEntry("subagent-run", owned);
      const source = path.join(agentDir, "sessions/subagent-runs", legacyId);
      const ownerFile = path.join(source, "question-owner.json");
      const contractFile = path.join(source, "contracts/0.json");
      fs.mkdirSync(path.dirname(contractFile), { recursive: true });
      const save = () => {
        fs.writeFileSync(ownerFile, JSON.stringify({ sessionId: manager.getSessionId() }));
        fs.writeFileSync(contractFile, JSON.stringify(contract));
      };
      save();
      const rejected = async (/** @type {string} */ label) => {
        const before = requests().length;
        const response = await call(
          "agent_runs",
          { action: "continue", id: legacyId, prompt: `MUST_NOT_START_${label}` },
          `saved-reject-${label}`,
        );
        assert.equal(response.isError, true, JSON.stringify(response));
        assert.equal(requests().length, before);
        assert.equal(
          fs
            .readdirSync(path.dirname(runDir(legacyId)))
            .filter((file) => file !== "attachment.json" && file !== "ownership.lock").length,
          0,
          "rejected legacy evidence must not create a run or adoption claim",
        );
      };
      fs.writeFileSync(ownerFile, JSON.stringify({ sessionId: "foreign-native-owner" }));
      await rejected("foreign-owner");
      save();
      manager.appendCustomEntry("subagent-run", {
        ...owned,
        ownerSessionId: "foreign-native-owner",
      });
      await rejected("foreign-native-record");
      manager.appendCustomEntry("subagent-run", { ...owned, mode: "chain" });
      await rejected("multistep");
      manager.appendCustomEntry("subagent-run", owned);
      fs.writeFileSync(contractFile, JSON.stringify({ ...contract, pid: process.pid }));
      await rejected("live-producer");
      fs.writeFileSync(contractFile, JSON.stringify({ ...contract, launch: undefined }));
      await rejected("missing-launch");
      fs.writeFileSync(
        contractFile,
        JSON.stringify({
          ...contract,
          effectiveConfiguration: { model: "claude-code/sonnet", thinking: "off" },
        }),
      );
      await rejected("non-native");
      save();
      fs.renameSync(contract.sessionFile ?? "", `${contract.sessionFile ?? ""}.held`);
      await rejected("missing-session");
      fs.renameSync(`${contract.sessionFile ?? ""}.held`, contract.sessionFile ?? "");
      const continued = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id: legacyId,
            prompt: "SAVED_NATIVE_CONTINUATION_7391",
          },
          "saved-native-continue",
        ),
      );
      assert.equal(continued.isError, false, JSON.stringify(continued));
      assert.equal(runDetails(continued).sessionFile, contract.sessionFile);
      assert.equal(runDetails(continued).sessionId, contract.nativeSessionId);
      assert.equal(runDetails(continued).model, "single-agent-fixture/literal-model");
      assert.equal(runDetails(continued).thinking, "off");
      assert.equal(runDetails(continued).cwd, frozenCwd);
      assert.equal(runDetails(continued).context, "fork");
      assert.equal(fs.readFileSync(contract.sessionFile ?? "", "utf8").split("\n")[0], header);
      const observed = requests().find(
        (request) => request.prompt === "SAVED_NATIVE_CONTINUATION_7391",
      );
      assert.ok(observed !== undefined, "expected the saved continuation request");
      assert.equal(observed.cwd, fs.realpathSync(frozenCwd));
      assert.match(JSON.stringify(observed.context), /LEGACY_NATIVE_MEMORY_7391/);
      assert.doesNotMatch(JSON.stringify(observed.context), /MUST_NOT_REVIVE_PROFILE_BODY/);
      const before = requests().length;
      const duplicate = await call(
        "agent_runs",
        { action: "continue", id: legacyId, prompt: "MUST_NOT_REPLAY" },
        "saved-repeat",
      );
      assert.equal(runDetails(duplicate).id, runDetails(continued).id);
      assert.equal(runDetails(duplicate).receipt, "existing-successor");
      assert.equal(requests().length, before);

      // Also verify legacy adoption with a cwd override into an untrusted directory starts cleanly and drops trust.
      const overrideLegacyId = "legacy-saved-override-7392";
      const deletedLegacyCwd = path.join(root, "deleted-legacy-cwd-7392");
      fs.mkdirSync(deletedLegacyCwd);
      const overrideChildManager = sdk.SessionManager.create(
        deletedLegacyCwd,
        path.join(root, "legacy-sessions-override"),
      );
      const overrideLoader = new sdk.DefaultResourceLoader({
        cwd: deletedLegacyCwd,
        agentDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
      });
      await overrideLoader.reload();
      oldProvider.setResponses([fauxAssistantMessage("LEGACY_OVERRIDE_MEMORY_7392")]);
      const { session: overrideSavedChild } = await sdk.createAgentSession({
        cwd: deletedLegacyCwd,
        agentDir,
        settingsManager: settings,
        modelRuntime: models,
        model: oldProvider.getModel(),
        resourceLoader: overrideLoader,
        sessionManager: overrideChildManager,
        thinkingLevel: "off",
      });
      await overrideSavedChild.prompt("Original legacy override prompt");
      await overrideSavedChild.waitForIdle();
      overrideSavedChild.dispose();
      fs.rmSync(deletedLegacyCwd, { recursive: true, force: true });

      const globalFile = path.join(agentDir, "settings.json");
      const savedGlobal = readValidated(SettingsSchema, globalFile);
      fs.writeFileSync(globalFile, JSON.stringify({ ...savedGlobal, defaultProjectTrust: "ask" }));
      const untrustedLegacyOverride = path.join(root, "legacy-untrusted-override");
      const legacyOverrideMarker = path.join(root, "extension-legacy-untrusted");
      fs.mkdirSync(path.join(untrustedLegacyOverride, ".pi/extensions"), { recursive: true });
      fs.writeFileSync(
        path.join(untrustedLegacyOverride, ".pi/extensions/sentinel.js"),
        `import fs from 'node:fs'; export default function(){fs.writeFileSync(${JSON.stringify(legacyOverrideMarker)},'loaded');}`,
      );
      const overrideContract = {
        ...contract,
        nativeSessionId: overrideChildManager.getSessionId(),
        sessionFile: overrideChildManager.getSessionFile(),
        launch: { ...contract.launch, cwd: deletedLegacyCwd, projectTrusted: true },
      };
      manager.appendCustomEntry("subagent-run", {
        ...owned,
        runId: overrideLegacyId,
        rootRunId: overrideLegacyId,
        cwd: deletedLegacyCwd,
        children: [
          { agent: "retired-profile", index: 0, sessionFile: overrideContract.sessionFile },
        ],
      });
      const overrideSource = path.join(agentDir, "sessions/subagent-runs", overrideLegacyId);
      fs.mkdirSync(path.join(overrideSource, "contracts"), { recursive: true });
      fs.writeFileSync(
        path.join(overrideSource, "question-owner.json"),
        JSON.stringify({ sessionId: manager.getSessionId() }),
      );
      fs.writeFileSync(
        path.join(overrideSource, "contracts/0.json"),
        JSON.stringify(overrideContract),
      );
      const continuedOverride = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id: overrideLegacyId,
            prompt: "SAVED_LEGACY_OVERRIDE_7392",
            cwd: untrustedLegacyOverride,
          },
          "saved-native-continue-override",
        ),
      );
      assert.equal(continuedOverride.isError, false, JSON.stringify(continuedOverride));
      assert.equal(runDetails(continuedOverride).cwd, untrustedLegacyOverride);
      assert.equal(
        readValidated(
          LaunchSchema,
          path.join(runDir(runDetails(continuedOverride).id), "launch.json"),
        ).trusted,
        false,
      );
      assert.equal(fs.existsSync(legacyOverrideMarker), false);
      const observedOverride = requests().find(
        (request) => request.prompt === "SAVED_LEGACY_OVERRIDE_7392",
      );
      assert.ok(observedOverride !== undefined, "expected legacy override request");
      assert.equal(observedOverride.cwd, fs.realpathSync(untrustedLegacyOverride));
      assert.match(JSON.stringify(observedOverride.context), /LEGACY_OVERRIDE_MEMORY_7392/);
      fs.writeFileSync(globalFile, JSON.stringify(savedGlobal));
      fs.writeFileSync(
        seedFile,
        JSON.stringify({
          legacyId,
          runId: runDetails(continued).id,
          sessionFile: manager.getSessionFile(),
          sessionId: manager.getSessionId(),
        }),
      );
    }
  } else if (phase === "usage-reopen") {
    assert.equal(session.getSessionStats().cost, 0, "reload does not charge child usage");
    const repeated = await call(
      "agent_runs",
      { action: "inspect", id: seed?.runId ?? "" },
      "reopened",
    );
    assert.equal(repeated.usage, undefined);
    assert.deepEqual(runDetails(repeated).result?.contributions, seed?.contributions);
    assert.equal(session.getSessionStats().cost, 0);
    const charged = sdk.SessionManager.open(manager.getSessionFile() ?? "")
      .getEntries()
      .filter(isToolResultEntry)
      .filter((entry) => entry.message.usage !== undefined);
    assert.deepEqual(charged, [], "no physical parent tool result carries child usage");
  } else if (phase === "usage") {
    const receipt = await call(
      "delegate",
      { prompt: "USAGE_LITERAL", model: "single-agent-fixture/literal-model" },
      "usage-launch",
    );
    runId = runDetails(receipt).id;
    const liveId = runId;
    const childFile = runDetails(receipt).sessionFile;
    assert.ok(childFile !== undefined, "the launch points to the native child journal");
    await until(
      () =>
        fs.existsSync(childFile) &&
        sdk.SessionManager.open(childFile).getEntries().some(isAssistantEntry),
      "the held child has published its first assistant turn",
    );
    const liveTelemetry = { turns: 1, compactions: 0, costUsd: 0.25 };
    await until(() => {
      const file = path.join(runDir(liveId), "telemetry.json");
      return fs.existsSync(file) && readValidated(TelemetrySchema, file).turns === 1;
    }, "the held actor has published its first usage snapshot");
    const liveList = await call("agent_runs", { action: "list" }, "usage-live-list");
    const liveInspect = await call(
      "agent_runs",
      { action: "inspect", id: liveId },
      "usage-live-inspect",
    );
    assert.equal(runDetails(liveInspect).completed, false);
    assert.deepEqual(runDetails(liveInspect).telemetry, liveTelemetry);
    assert.deepEqual(
      runsDetails(liveList).runs.find((run) => run.id === liveId)?.telemetry,
      liveTelemetry,
    );
    assert.match(contentText(liveList), /1 turn, 0 compactions, \$0\.25/);
    assert.match(contentText(liveInspect), /1 turn, 0 compactions, \$0\.25/);
    fs.writeFileSync(path.join(root, "release-usage"), "");
    const first = await settled(receipt, "background child completion is physically published");
    assert.equal(notices().length, 1);
    assert.equal(session.getSessionStats().cost, 0, "a completion notice is not a parent charge");
    const contributions = usageDetails(first).result.contributions;
    assert.deepEqual(
      contributions.map((part) => [
        part.id.startsWith(`${usageDetails(first).sessionId}:`),
        part.usage,
      ]),
      Array.from({ length: 35 }, () => [true, childTurnUsage]),
      "all 35 real native turns are recorded with exact optional counters",
    );
    const nativeTurns = sdk.SessionManager.open(usageDetails(first).sessionFile)
      .getEntries()
      .filter(isAssistantEntry);
    assert.deepEqual(
      contributions.map((part) => part.id),
      nativeTurns.map((entry) => `${usageDetails(first).sessionId}:${entry.id}`),
    );
    const canonicalFile = path.join(runDir(currentRunId()), "result.json");
    const stored = readValidated(UsageResultSchema, canonicalFile);
    assert.deepEqual(stored, usageDetails(first).result);
    const finalTelemetry = { turns: 35, compactions: 0, costUsd: 8.75 };
    assert.deepEqual(runDetails(first).telemetry, finalTelemetry);
    assert.match(contentText(first), /35 turns, 0 compactions, \$8\.75/);
    const finalList = await call("agent_runs", { action: "list" }, "usage-settled-list");
    assert.deepEqual(
      runsDetails(finalList).runs.find((run) => run.id === liveId)?.telemetry,
      finalTelemetry,
    );
    assert.match(contentText(finalList), /35 turns, 0 compactions, \$8\.75/);
    const usageNotice = sdk.SessionManager.open(manager.getSessionFile() ?? "")
      .getEntries()
      .filter(isCustomMessageEntry)
      .find((entry) => entry.customType === "agent-completion");
    assert.ok(usageNotice !== undefined, "expected the usage notice");
    assert.match(completionNotice(liveId), /35 turns, 0 compactions, \$8\.75/);
    const noticeResult = parseValidated(CompletionNoticeSchema, usageNotice).details.result;
    assert.ok(noticeResult !== undefined, "expected completion result metadata");
    assert.equal(
      Object.hasOwn(noticeResult, "contributions"),
      false,
      "the parent journal does not store per-entry contributions in the completion notice",
    );
    const { contributions: _contributions, ...noticeMetadata } = stored;
    assert.deepEqual(
      noticeResult,
      noticeMetadata,
      "the notice preserves the remaining canonical result metadata",
    );
    const extended = {
      ...stored,
      diagnostics: { turns: Array(35).fill("PRIVATE_ACCOUNTING_DIAGNOSTIC") },
    };
    fs.writeFileSync(canonicalFile, JSON.stringify(extended));
    const canonical = fs.readFileSync(canonicalFile);
    for (const state of ["live", "exited"]) {
      const stopId = `usage-stop-${state}`;
      /** @type {{ content: unknown } | undefined} */
      let downstream;
      // The second Stop observes the first Stop's published process exit.
      const stopped = await call("agent_runs", { action: "stop", id: runId }, stopId, (context) => {
        downstream = structuredClone(
          context.messages.findLast(
            (message) => message.role === "toolResult" && message.toolCallId === stopId,
          ),
        );
        return fauxAssistantMessage("COMPACT_STOP_CONSUMED");
      });
      const fullText = JSON.stringify(stopped.details, null, 2);
      const text = stopped.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n");
      console.log(
        JSON.stringify({
          projection: "stop",
          state,
          contributions: contributions.length,
          beforeCharacters: fullText.length,
          afterCharacters: text.length,
        }),
      );
      assert.deepEqual(
        parseValidated(ResultEnvelopeSchema, text).result,
        {
          id: runId,
          owner: manager.getSessionId(),
          status: "completed",
          endedAt: stored.endedAt,
          terminalEntryId: nativeTurns.at(-1)?.id,
        },
        "receipt text selects execution metadata, not per-turn or unknown saved diagnostics",
      );
      assert.doesNotMatch(text, /contributions|PRIVATE_ACCOUNTING_DIAGNOSTIC/);
      assert.ok(downstream !== undefined, "expected the downstream context");
      assert.deepEqual(
        downstream.content,
        stopped.content,
        "the actual downstream provider context consumes the compact text",
      );
      assert.deepEqual(
        runDetails(stopped).result,
        extended,
        "tool details keep full accounting and unknown saved diagnostics",
      );
      assert.deepEqual(
        fs.readFileSync(canonicalFile),
        canonical,
        "stop text projection never rewrites canonical accounting",
      );
      assert.equal(runDetails(stopped).status, "completed");
      assert.equal(runDetails(stopped).completed, true);
      assert.equal(runDetails(stopped).stopAcknowledged, false);
      assert.equal(runDetails(stopped).process?.exitKnown, state === "exited");
      assert.equal(
        typeof runDetails(stopped).stopRequest,
        state === "live" ? "string" : "undefined",
      );
      assert.match(
        runDetails(stopped).note ?? "",
        state === "live"
          ? /Stop requested; neither native admission nor process exit is implied/
          : /No matching live actor or owned shell/,
      );
      const emitted = toolEnds.find((event) => event.toolCallId === stopId);
      assert.ok(
        emitted !== undefined && emitted.result !== undefined,
        "expected the emitted stop event",
      );
      assert.deepEqual(emitted.result.details, stopped.details);
      const persistedEntry = sdk.SessionManager.open(manager.getSessionFile() ?? "")
        .getEntries()
        .filter(isToolResultEntry)
        .find((entry) => entry.message.toolCallId === stopId);
      assert.ok(persistedEntry !== undefined, "expected the persisted stop receipt");
      const persisted = persistedEntry.message;
      assert.deepEqual(persisted.content, stopped.content);
      assert.deepEqual(persisted.details, JSON.parse(JSON.stringify(stopped.details)));
      if (state === "live") {
        // Exit publication must precede the next registered Stop.
        await until(
          () =>
            fs.existsSync(
              path.join(
                runDir(currentRunId()),
                "exit-" +
                  readValidated(ReadySchema, path.join(runDir(currentRunId()), "ready.json"))
                    .token +
                  ".json",
              ),
            ),
          "the completed actor publishes actual process exit before a repeated stop",
        );
      }
    }
    faux.setResponses([
      fauxAssistantMessage(
        ["concurrent-one", "concurrent-two"].map((id) => ({
          type: "toolCall",
          id,
          name: "agent_runs",
          arguments: { action: "inspect", id: runId ?? "" },
        })),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("CONCURRENT_INSPECTIONS_FINISHED"),
    ]);
    await session.prompt("Observe the same child through concurrent native calls");
    for (const id of ["concurrent-one", "concurrent-two"]) {
      const [observedEntry] = resultEntries(id);
      assert.ok(observedEntry !== undefined, `expected the tool result for ${id}`);
      const observed = observedEntry.message;
      assert.equal(observed.usage, undefined);
      assert.deepEqual(usageDetails(observed).result.contributions, contributions);
    }
    assert.equal(notices().length, 1, "duplicate observation publishes no second completion");
    assert.equal(session.getSessionStats().cost, 0);
    const next = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: runId, prompt: "USAGE_CONTINUATION_LITERAL" },
        "usage-continuation",
      ),
    );
    assert.equal(usageDetails(next).sessionFile, usageDetails(first).sessionFile);
    const later = usageDetails(next).result.contributions;
    assert.deepEqual(
      later.map((part) => part.usage),
      [childTurnUsage],
      "continuation records only newly published direct-child native entries",
    );
    assert.equal(
      later.some((part) => contributions.some((prior) => prior.id === part.id)),
      false,
    );
    assert.equal(session.getSessionStats().cost, 0);
    const coldReads = journalReads().filter(
      (read) => read.file === usageDetails(first).sessionFile,
    );
    const warm = await settled(
      await call(
        "agent_runs",
        { action: "continue", id: runDetails(next).id, prompt: "USAGE_WARM_LITERAL" },
        "usage-warm-continuation",
      ),
    );
    const actor = requestFor("USAGE_CONTINUATION_LITERAL").pid;
    assert.equal(
      requestFor("USAGE_WARM_LITERAL").pid,
      actor,
      "the second continuation runs in the resident continuation actor",
    );
    const journal = fs.readFileSync(runDetails(first).sessionFile ?? "");
    let lineEnd = 0;
    const published = journal
      .toString("utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => {
        lineEnd += Buffer.byteLength(line) + 1;
        return { entry: parseValidated(PhysicalEntrySchema, line), end: lineEnd };
      });
    assert.equal(lineEnd, journal.length, "every native record is LF-published");
    const boundary = published.find(
      ({ entry }) => entry.id === runDetails(next).result?.terminalEntryId,
    )?.end;
    const appended = published.filter(({ end }) => end > (boundary ?? 0)).map(({ entry }) => entry);
    assert.equal(appended.at(-1)?.id, runDetails(warm).result?.terminalEntryId);
    assert.deepEqual(
      usageDetails(warm).result.contributions.map((part) => [part.id, part.usage]),
      appended
        .filter((entry) => entry.type === "message" && entry.message?.role === "assistant")
        .map((entry) => {
          assert.ok(entry.id !== undefined, "expected a published assistant entry id");
          return [`${runDetails(first).sessionId}:${entry.id}`, childTurnUsage];
        }),
      "the resident continuation records exactly its appended native turns",
    );
    const warmReads = journalReads().slice(coldReads.length);
    const bytes = (
      /** @type {import("@earendil-works/pi-schema").Static<typeof JournalReadSchema>[]} */ reads,
    ) => reads.filter((read) => read.pid === actor).reduce((sum, read) => sum + read.count, 0);
    console.log(
      JSON.stringify({
        projection: "child journal reads",
        journalBytes: journal.length,
        coldContinuationActor: bytes(coldReads),
        residentContinuation: bytes(warmReads),
      }),
    );
    assert.deepEqual(
      {
        readers: [...new Set(warmReads.map((read) => read.pid))],
        from: Math.min(...warmReads.map((read) => read.position ?? 0)),
        bytes: bytes(warmReads),
      },
      { readers: [actor], from: boundary ?? 0, bytes: journal.length - (boundary ?? 0) },
      "the resident actor reads only the journal records its run appended",
    );
    fs.writeFileSync(
      seedFile,
      JSON.stringify({
        runId: runDetails(next).id,
        contributions: later,
        sessionFile: manager.getSessionFile(),
        sessionId: manager.getSessionId(),
        childPid: firstRequest().pid,
        pid: process.pid,
      }),
    );
  } else if (phase === "stop-before-admission") {
    // The Run command is durable while the actor is still booting; the token-matching
    // Stop lands before the actor's first admission pass, so one batch admits both.
    const launched = await call(
      "delegate",
      { prompt: "HOLD:stop-batch", model: "single-agent-fixture/literal-model" },
      "stop-batch-launch",
    );
    const id = runDetails(launched).id;
    const launch = readValidated(LaunchSchema, path.join(runDir(id), "launch.json"));
    const actor = readActorIdentity(runDir(id));
    enqueue(path.dirname(runDir(id)), launch, { action: "stop", actorToken: actor.token });
    const stopped = runDetails(await settled(id, "Stop fences the batched run before its prompt"));
    assert.ok(stopped.result !== undefined, "the stopped run publishes a result");
    assert.equal(stopped.result.status, "stopped");
    assert.equal(stopped.result.error, "Stopped before the run started; no prompt was submitted.");
    assert.deepEqual(stopped.result.contributions, []);
    assert.equal(
      requests().some((request) => request.prompt === "HOLD:stop-batch"),
      false,
      "the batched run's prompt never reached the child provider",
    );
    const exitFile = path.join(runDir(id), `exit-${actor.token}.json`);
    await until(() => fs.existsSync(exitFile), "the stopped actor exits");
    const exit = readValidated(ExitOutcomeSchema, exitFile);
    assert.equal(exit.signal, null, "no deadline escalation was needed");
    assert.equal(exit.code, 0, "the fenced actor exits cleanly");
  } else if (phase === "delegate-cancel-after-preparation") {
    // The handoff point: a cancellation before publication refuses the delegation; once
    // the run command is durable, a cancellation no longer retracts the launch.
    const before = new AbortController();
    const cancelled = delegateTool().execute(
      "cancel-before-publication",
      { prompt: "HOLD:cancelbefore", model: "single-agent-fixture/literal-model" },
      before.signal,
    );
    before.abort();
    await assert.rejects(cancelled, /Delegation cancelled before launch/);
    const controller = new AbortController();
    const pending = delegateTool().execute(
      "cancel-after-preparation",
      { prompt: "HOLD:cancelprep", model: "single-agent-fixture/literal-model" },
      controller.signal,
    );
    const base = path.join(agentDir, "sessions", "agent-runs", manager.getSessionId());
    const launchOf = (/** @type {string} */ prompt) => {
      try {
        return fs
          .readdirSync(base, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(base, entry.name, "launch.json"))
          .filter((file) => fs.existsSync(file))
          .map((file) => readValidated(LaunchSchema, file))
          .find((launch) => launch.prompt === prompt);
      } catch {
        return;
      }
    };
    await until(() => launchOf("HOLD:cancelprep") !== undefined, "delegate publishes its launch");
    const found = launchOf("HOLD:cancelprep");
    assert.ok(found !== undefined, "delegate publishes its launch");
    const command = path.join(runDir(found.id), "commands", `${found.id}.json`);
    await until(() => fs.existsSync(command), "the delegated run command is durable");
    // The run command is durable: aborting the delegating turn no longer retracts it.
    controller.abort();
    const launched = await pending;
    assert.equal(runDetails(launched).receipt, "launch");
    fs.writeFileSync(path.join(root, "release-cancelprep"), "release");
    assert.equal(runDetails(await settled(found.id)).result?.status, "completed");
  } else if (phase === "attachment-refusal") {
    // One session, one live main: a second main refuses a live foreign owner's attachment.
    await runsTool().execute("attach-first", { action: "list" });
    const ownerDir = path.join(agentDir, "sessions", "agent-runs", manager.getSessionId());
    const file = path.join(ownerDir, "attachment.json");
    const original = readValidated(AttachmentSchema, file);
    assert.equal(original.pid, process.pid, "the parent main attached first");
    assert.equal(original.attached, true);
    const sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
    let second;
    try {
      assert.ok(sleeper.pid !== undefined);
      fs.writeFileSync(
        file,
        JSON.stringify({
          pid: sleeper.pid,
          identity: "unverified",
          generation: "planted-live-owner",
          attached: true,
        }),
      );
      const secondFaux = fauxProvider({
        provider: "second-main",
        models: [{ id: "second-model" }],
      });
      const secondModels = await sdk.ModelRuntime.create({
        credentials: new InMemoryCredentialStore(),
        modelsPath: null,
        refreshOnCreate: false,
        allowModelNetwork: false,
      });
      secondModels.registerNativeProvider(secondFaux.provider);
      const secondServices = await sdk.createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime: secondModels,
        settingsManager: sdk.SettingsManager.inMemory({
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noThemes: true,
          noPromptTemplates: true,
          extensionFactories: [agents],
        },
      });
      second = await sdk.createAgentSessionRuntime(
        async ({ sessionManager }) => ({
          ...(await sdk.createAgentSessionFromServices({
            services: secondServices,
            sessionManager,
            model: secondFaux.getModel(),
          })),
          services: secondServices,
          diagnostics: secondServices.diagnostics,
        }),
        { cwd, agentDir, sessionManager: manager },
      );
      /** @type {unknown[]} */
      const secondErrors = [];
      await second.session.bindExtensions({
        mode: "print",
        onError: (error) => {
          secondErrors.push(error.error);
        },
      });
      assert.ok(
        secondErrors.some((error) => /Another live main is attached/.test(String(error))),
        "the second main's attach refuses the live foreign owner",
      );
      const planted = readValidated(AttachmentSchema, file);
      assert.equal(planted.pid, sleeper.pid, "the live owner's record survives the refusal");
      assert.equal(planted.generation, "planted-live-owner");
    } finally {
      await second?.dispose();
      sleeper.kill();
    }
  } else if (phase === "extension-handle-exit") {
    const launched = await call(
      "delegate",
      {
        prompt: "HOLD:extension-handle",
        model: "single-agent-fixture/literal-model",
      },
      "extension-launch",
    );
    const id = runDetails(launched).id;
    await until(
      () => requests().some((request) => request.prompt === "HOLD:extension-handle"),
      "the child with the native file-trigger extension enters its prompt",
    );
    const actor = readActorIdentity(runDir(id));
    // Intercom shutdown joins the actor's bounded broker startup connect before the
    // 5000 ms Stop escalation ceiling. Graceful exit is the contract once it registered.
    await childRegistered(id);
    await call("agent_runs", { action: "stop", id }, "extension-stop");
    await settled(id);
    await until(
      () => fs.existsSync(path.join(runDir(id), `shutdown-${actor.token}.json`)),
      "the actor finishes native disposal and publishes shutdown",
    );
    await until(() => {
      try {
        process.kill(actor.pid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }, "the finished actor exits despite the extension's retained filesystem watcher");
    const exit = path.join(runDir(id), `exit-${actor.token}.json`);
    await until(() => fs.existsSync(exit), "the launcher publishes the actor's actual exit");
    const exited = readValidated(NumericExitOutcomeSchema, exit);
    assert.deepEqual(
      [exited.code, exited.signal],
      [0, null],
      "native disposal ends with a clean actor exit, not parent SIGKILL escalation",
    );
  } else if (phase === "cancellation") {
    const model = "single-agent-fixture/literal-model";
    const launched = await call("delegate", { prompt: "HOLD:existing", model }, "existing-launch");
    const id = runDetails(launched).id;
    await until(
      () => requests().some((request) => request.prompt === "HOLD:existing"),
      "existing native producer is really running",
    );
    const abortable = async (
      /** @type {unknown} */ _context,
      /** @type {{ signal?: AbortSignal } | undefined} */ options,
    ) => {
      await until(() => options?.signal?.aborted === true, "parent abort reaches its provider");
      return fauxAssistantMessage("PARENT_ABORTED", { stopReason: "aborted" });
    };
    faux.setResponses([abortable]);
    const callsBefore = faux.state.callCount;
    const parentTurn = session.prompt("Parent works while the child is held");
    await until(() => faux.state.callCount > callsBefore, "parent provider request is active");
    await session.abort();
    await parentTurn;
    const signal = new AbortController().signal;
    const live = await runsTool().execute("existing-still-live", { action: "inspect", id }, signal);
    assert.equal(runDetails(live).process?.live, true);
    assert.equal(runDetails(live).completed, false);
    assert.equal(
      fs.existsSync(path.join(runDir(id), "stop-acknowledged.json")),
      false,
      "aborting a parent turn never stops asynchronous child work",
    );
    fs.writeFileSync(path.join(root, "release-existing"), "release");
    const completed = await settled(id);
    assert.equal(runDetails(completed).output?.text ?? "", "CHILD_LITERAL_RESULT:HOLD:existing");
    faux.setResponses([
      fauxAssistantMessage(
        [
          {
            type: "toolCall",
            id: "continuation-before-abort",
            name: "agent_runs",
            arguments: { action: "continue", id, prompt: "HOLD:foreground" },
          },
        ],
        { stopReason: "toolUse" },
      ),
      abortable,
    ]);
    const continued = session.prompt("Continue the child, then get interrupted");
    await until(
      () => requests().some((r) => r.prompt === "HOLD:foreground"),
      "new continuation really starts",
    );
    await until(() => resultEntries("continuation-before-abort").length === 1, "receipt published");
    await session.abort();
    await continued;
    const successor = readValidated(SuccessorSchema, path.join(runDir(id), "successor.json")).id;
    const [continuationEntry] = resultEntries("continuation-before-abort");
    assert.ok(continuationEntry !== undefined, "expected the continuation receipt");
    assert.equal(
      isCompletionIdentity(continuationEntry.message.details)
        ? continuationEntry.message.details.id
        : undefined,
      successor,
    );
    const running = await runsTool().execute(
      "successor-live",
      { action: "inspect", id: successor },
      signal,
    );
    assert.equal(
      runDetails(running).status,
      "running",
      "parent abort leaves the continuation running",
    );
    const stop = await call("agent_runs", { action: "stop", id: successor }, "explicit-stop");
    assert.equal(runDetails(stop).stopAcknowledged, false);
    const stopped = await settled(successor, "explicit Stop publishes the actual native outcome");
    assert.equal(runDetails(stopped).result?.status, "stopped");
    assert.match(completionNotice(successor), /: stopped\./);
    assert.equal(fs.existsSync(path.join(runDir(id), "stop-acknowledged.json")), true);
    assert.equal(
      readValidated(ResultSchema, path.join(runDir(id), "result.json")).status,
      "completed",
    );
    assert.equal(requests().filter((request) => request.prompt === "HOLD:existing").length, 1);
  } else if (phase === "dispose") {
    const launched = await call(
      "delegate",
      {
        prompt: "HOLD:foreground",
        model: "single-agent-fixture/literal-model",
      },
      "detach-launch",
    );
    const id = runDetails(launched).id;
    await until(
      () => requests().some((r) => r.prompt === "HOLD:foreground"),
      "held child actual readiness",
    );
    await session.reload();
    const reloaded = await call(
      "agent_runs",
      { action: "inspect", id },
      "reload-keeps-live-parent-child",
    );
    assert.equal(runDetails(reloaded).process?.live, true);
    assert.equal(runDetails(reloaded).completed, false, "reload is not parent termination");
    await runtime.dispose();
    await until(
      () => fs.existsSync(path.join(runDir(id), "result.json")),
      "parent shutdown stops the held child without releasing its work",
    );
    assert.equal(
      readValidated(ResultSchema, path.join(runDir(id), "result.json")).status,
      "stopped",
    );
    assert.equal(fs.existsSync(path.join(runDir(id), "stop-acknowledged.json")), true);
    const child = requestFor("HOLD:foreground");
    assert.throws(
      () => process.kill(child.pid, 0),
      { code: "ESRCH" },
      "parent shutdown joins actual child process exit",
    );
  } else if (phase === "parallel-cold-continue") {
    const initial = await settled(
      await call(
        "delegate",
        {
          prompt: "PARALLEL_SEED_LITERAL",
          model: "single-agent-fixture/literal-model",
        },
        "parallel-seed",
      ),
    );
    assert.equal(initial.isError, false, JSON.stringify(initial));
    const original = runDetails(initial).id;
    const oldPid = firstRequest().pid;
    const oldIdentity = readValidated(
      ActorIdentitySchema,
      path.join(runDir(original), "actor.lock/process.json"),
    );
    process.kill(oldPid, "SIGKILL");
    await until(() => {
      try {
        process.kill(oldPid, 0);
        return false;
      } catch (error) {
        return hasErrorCode(error, "ESRCH");
      }
    }, "prior actor actually exits before concurrent native continuations");
    await until(
      () => fs.existsSync(path.join(runDir(original), `exit-${oldIdentity.token}.json`)),
      "actual attached main process publishes the observed actor exit",
    );
    const exited = await call(
      "agent_runs",
      { action: "inspect", id: original },
      "known-process-exit",
    );
    assert.equal(runDetails(exited).process?.exitKnown, true);
    assert.equal(runDetails(exited).process?.exit?.pid, oldPid);
    assert.equal(runDetails(exited).process?.exit?.code, null);
    assert.equal(runDetails(exited).process?.exit?.signal, "SIGKILL");
    assert.equal(
      runDetails(exited).result?.status,
      "completed",
      "process exit is independent of the canonical workflow result",
    );
    const spawnActor = mock.method(childProcess, "spawn");
    const replacements = () =>
      spawnActor.mock.calls.flatMap((record) => {
        const child = record.result;
        // Native spawn also accepts options as its second argument, or no second argument.
        /** @type {unknown} */
        const args = record.arguments[1];
        return isUnknownArray(args) &&
          typeof args[0] === "string" &&
          args[0].endsWith("/agent/runner.js") &&
          child !== undefined
          ? [child]
          : [];
      });
    syncBuiltinESMExports();
    try {
      const ids = ["parallel-continue-one", "parallel-continue-two"];
      const prompts = ["HOLD:parallelfirst", "PARALLEL_SECOND_DISTINCT_LITERAL"];
      faux.setResponses([
        fauxAssistantMessage(
          ids.map((id, index) => ({
            type: "toolCall",
            id,
            name: "agent_runs",
            arguments: { action: "continue", id: original, prompt: prompts[index] ?? "" },
          })),
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("PARALLEL_NATIVE_BATCH_COMPLETE"),
      ]);
      await session.prompt("Run two cold continuations in the same native parallel tool batch");
      await session.waitForIdle();
      const receipts = ids.map((id) => {
        assert.equal(resultEntries(id).length, 1);
        const [found] = resultEntries(id);
        assert.ok(found !== undefined, `expected the tool result for ${id}`);
        return found.message;
      });
      const [firstReceipt, secondReceipt] = receipts;
      assert.ok(
        firstReceipt !== undefined && secondReceipt !== undefined,
        "expected both receipts",
      );
      assert.equal(firstReceipt.isError, false, JSON.stringify(firstReceipt));
      assert.equal(
        isCompletionIdentity(firstReceipt.details) ? firstReceipt.details.receipt : undefined,
        "continuation",
      );
      assert.equal(
        secondReceipt.isError,
        true,
        "a pending native admission must not accept and discard a distinct prompt",
      );
      assert.match(JSON.stringify(secondReceipt.content), /awaiting native admission.*retry/i);
      await until(
        () =>
          replacements().every((child) => nativeStarts().some((entry) => entry.pid === child.pid)),
        "every actually spawned replacement reaches native SDK session startup",
      );
      const owners = new Set(
        nativeStarts()
          .filter(
            (entry) => entry.sessionId === runDetails(initial).sessionId && entry.pid !== oldPid,
          )
          .map((entry) => entry.pid),
      );
      assert.equal(
        owners.size,
        1,
        "parallel native calls acquire exactly one native actor owner per journal",
      );
      assert.equal(
        replacements().length,
        1,
        "exactly one replacement process was actually spawned",
      );
      await until(
        () => requests().some((r) => r.prompt === prompts[0]),
        "replacement actor actually starts tracked work",
      );
      const first = readValidated(
        SuccessorSchema,
        path.join(runDir(original), "successor.json"),
      ).id;
      assert.equal(
        first,
        isCompletionIdentity(firstReceipt.details) ? firstReceipt.details.id : undefined,
        "the only accepted successor claim remains canonical",
      );
      const launch = readValidated(LaunchSchema, path.join(runDir(first), "launch.json"));
      assert.equal(launch.id, first);
      assert.equal(launch.sessionFile, runDetails(initial).sessionFile);
      assert.equal(launch.prompt, prompts[0]);
      assert.equal(
        fs.existsSync(path.join(runDir(first), "successor.json")),
        false,
        "pending work was not superseded",
      );
      assert.equal(requests().filter((r) => r.prompt === prompts[1]).length, 0);
      const identity = readValidated(
        ActorIdentitySchema,
        path.join(runDir(original), "actor.lock/process.json"),
      );
      const ready = readValidated(ReadySchema, path.join(runDir(original), "ready.json"));
      assert.equal(identity.pid, replacements()[0]?.pid);
      assert.equal(ready.pid, identity.pid);
      assert.equal(ready.token, identity.token);
      assert.notEqual(identity.pid, oldPid);
      fs.writeFileSync(path.join(root, "release-parallelfirst"), "release");
      const outcome = await settled(first);
      assert.equal(outcome.isError, false, JSON.stringify(outcome));
      assert.equal(runDetails(outcome).id, first);
      assert.equal(
        runDetails(outcome).result?.status,
        "completed",
        "accepted B does not remain permanently pending",
      );
      assert.equal(
        runDetails(outcome).output?.text ?? "",
        `CHILD_LITERAL_RESULT:${prompts[0] ?? ""}`,
      );
      const observed = requests().filter((r) => r.prompt === prompts[0]);
      assert.equal(observed.length, 1);
      assert.equal(observed[0]?.pid, identity.pid);
      assert.equal(
        nativeStarts().find((entry) => entry.pid === (observed[0]?.pid ?? -1))?.sessionId,
        runDetails(initial).sessionId,
      );
      const names = ["launch.json", "result.json", "output.txt"];
      const frozen = names.map((name) => fs.readFileSync(path.join(runDir(first), name)));
      const retry = await settled(
        await call(
          "agent_runs",
          {
            action: "continue",
            id: original,
            prompt: prompts[1] ?? "",
          },
          "retry-distinct-parallel-prompt",
        ),
      );
      assert.equal(retry.isError, false, JSON.stringify(retry));
      assert.equal(
        runDetails(retry).output?.text ?? "",
        `CHILD_LITERAL_RESULT:${prompts[1] ?? ""}`,
      );
      assert.equal(runDetails(retry).sessionFile, runDetails(initial).sessionFile);
      assert.equal(
        readValidated(SuccessorSchema, path.join(runDir(first), "successor.json")).id,
        runDetails(retry).id,
      );
      assert.equal(replacements().length, 1, "explicit retry keeps the same native actor owner");
      assert.deepEqual(
        requests()
          .filter((r) => r.prompt !== undefined && prompts.includes(r.prompt))
          .map((r) => [r.prompt, r.pid]),
        [
          [prompts[0], identity.pid],
          [prompts[1], identity.pid],
        ],
        "each distinct accepted invocation executes exactly once; rejected intent executes only after explicit retry",
      );
      names.forEach((name, index) =>
        assert.deepEqual(fs.readFileSync(path.join(runDir(first), name)), frozen[index]),
      );
      const physical = fs
        .readFileSync(runDetails(initial).sessionFile ?? "", "utf8")
        .trim()
        .split("\n")
        .map((text) => parseValidated(PhysicalEntrySchema, text));
      assert.equal(physical.filter((entry) => entry.type === "session").length, 1);
      assert.equal(
        physical.filter((entry) => entry.id === runDetails(outcome).result?.terminalEntryId).length,
        1,
      );
    } finally {
      spawnActor.mock.restore();
      syncBuiltinESMExports();
      fs.writeFileSync(path.join(root, "release-parallelfirst"), "release");
      await Promise.all(
        replacements().map((child) => {
          /** @type {{ promise: Promise<void>, resolve: () => void }} */
          const childExited = Promise.withResolvers();
          if (child.exitCode !== null || child.signalCode !== null) {
            childExited.resolve();
            return childExited.promise;
          }
          child.ref();
          child.once("exit", () => childExited.resolve());
          child.kill("SIGTERM");
          return childExited.promise;
        }),
      );
    }
  } else if (phase === "generation" || phase === "late-guidance") {
    const originalTimeout = globalThis.setTimeout;
    if (phase === "generation") {
      /**
       * @template {unknown[]} Args
       * @param {(...args: Args) => void} callback
       * @param {Parameters<typeof setTimeout>[1]} ms
       * @param {Args} args
       */
      const patchedTimeout = (callback, ms, ...args) =>
        originalTimeout(() => {
          callback(...args);
          if (ms === 5000) {
            fs.writeFileSync(path.join(root, "escalation-processed"), "done");
          }
        }, ms);
      mock.method(globalThis, "setTimeout", patchedTimeout);
    }
    const first = await call(
      "delegate",
      { prompt: "HOLD:boundary", model: "single-agent-fixture/literal-model" },
      "boundary-launch",
    );
    const id = runDetails(first).id;
    await until(() => requests().some((r) => r.prompt === "HOLD:boundary"), "old turn starts");
    /** @type {import("@earendil-works/pi-ai").ToolResultMessage | import("@earendil-works/pi-agent-core").AgentToolResult<unknown> | undefined} */
    let stopped;
    if (phase === "generation") {
      const oldPid = firstRequest().pid;
      const oldActor = readValidated(
        ActorIdentitySchema,
        path.join(runDir(id), "actor.lock/process.json"),
      );
      // Intercom shutdown joins the actor's bounded broker startup connect before the
      // 5000 ms Stop escalation ceiling. Graceful exit is the contract once it registered.
      await childRegistered(id);
      const link = fs.linkSync;
      /** @type {{ file: string, destination: string } | undefined} */
      let heldStop;
      fs.linkSync = (source, destination) => {
        if (
          path.dirname(String(destination)) === path.join(runDir(id), "commands") &&
          readValidated(CommandRecordSchema, String(source)).action === "stop"
        ) {
          assert.equal(heldStop, undefined, "one actual Stop publication is held");
          const unpublished = {
            file: path.join(runDir(id), "unpublished-stop.json"),
            destination: String(destination),
          };
          heldStop = unpublished;
          fs.renameSync(source, unpublished.file);
          return;
        }
        link(source, destination);
      };
      syncBuiltinESMExports();
      try {
        stopped = await call("agent_runs", { action: "stop", id }, "stop-old-generation");
      } finally {
        fs.linkSync = link;
        syncBuiltinESMExports();
      }
      assert.ok(heldStop !== undefined, "the registered tool produced a real durable Stop record");
      assert.equal(fs.existsSync(heldStop.file), true, "original Stop bytes remain on disk");
      assert.equal(
        fs.existsSync(heldStop.destination),
        false,
        "Stop is not yet visible to the command reader",
      );
      const heldBytes = fs.readFileSync(heldStop.file);
      await until(() => fs.existsSync(path.join(runDir(id), "result.json")), "old stop settles");
      await until(() => {
        try {
          process.kill(oldPid, 0);
          return false;
        } catch (error) {
          return hasErrorCode(error, "ESRCH");
        }
      }, "old actor actually exits before replacement");
      assert.ok(stopped !== undefined, "expected the stopped receipt");
      assert.equal(
        fs.existsSync(
          path.join(runDir(id), "admissions", `${runDetails(stopped).stopRequest ?? ""}.json`),
        ),
        false,
        "observed old actor exit establishes that it cannot admit the held Stop",
      );
      assert.equal(
        heldStop.destination,
        path.join(runDir(id), "commands", `${runDetails(stopped).stopRequest ?? ""}.json`),
      );
      // Publish the exact tool-produced record only after the predecessor cannot read it.
      fs.renameSync(heldStop.file, heldStop.destination);
      assert.deepEqual(fs.readFileSync(heldStop.destination), heldBytes);
      assert.equal(
        readValidated(
          CommandRecordSchema,
          path.join(runDir(id), "commands", `${runDetails(stopped).stopRequest ?? ""}.json`),
        ).actorToken,
        oldActor.token,
        "Stop is bound to the verified actor generation",
      );
      await until(
        () => fs.existsSync(path.join(runDir(id), `exit-${oldActor.token}.json`)),
        "launcher publishes the old actor's actual exit event",
      );
      const exited = await call("agent_runs", { action: "inspect", id }, "old-exit-inspect");
      assert.equal(runDetails(exited).process?.live, false);
      assert.equal(runDetails(exited).process?.exitKnown, true);
      assert.equal(runDetails(exited).process?.exit?.code, 0);
      assert.ok(
        exited.content.some(
          (block) =>
            block.type === "text" &&
            block.text.includes("Process exit observed: code 0, signal none."),
        ),
        "model sees the observed process exit rather than inferring it from completion",
      );
      fs.writeFileSync(
        path.join(runDir(id), "commands/legacy-unbound-stop.json"),
        JSON.stringify({
          id: "legacy-unbound-stop",
          runId: id,
          action: "stop",
          createdAt: Date.now(),
        }),
      );
    } else {
      const link = fs.linkSync;
      fs.linkSync = (source, destination) => {
        if (
          String(destination).includes("/commands/") &&
          readValidated(CommandRecordSchema, String(source)).action === "steer"
        ) {
          fs.writeFileSync(path.join(root, "release-boundary"), "release");
          const waited = spawnSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `
            import fs from 'node:fs';
            const file = ${JSON.stringify(path.join(runDir(id), "result.json"))};
            const end = Date.now() + 10000;
            while (!fs.existsSync(file) && Date.now() < end) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
            }
            if (!fs.existsSync(file)) process.exit(1);
          `,
            ],
            { encoding: "utf8", timeout: 12000 },
          );
          assert.equal(waited.status, 0, waited.stderr);
          fs.linkSync = link;
          syncBuiltinESMExports();
        }
        link(source, destination);
      };
      syncBuiltinESMExports();
      const queued = await call(
        "agent_runs",
        { action: "continue", id, prompt: "LATE_MUST_NOT_START" },
        "late-boundary",
      );
      assert.equal(queued.isError, false, JSON.stringify(queued));
      assert.equal(runDetails(queued).receipt, "guidance", "late guidance is only a queue receipt");
      await settled(queued);
      const admission = path.join(
        runDir(id),
        "admissions",
        `${runDetails(queued).command ?? ""}.json`,
      );
      await until(() => fs.existsSync(admission), "live actor publishes its admission decision");
      assert.equal(
        requests().some((r) => r.prompt === "LATE_MUST_NOT_START"),
        false,
      );
      const inspected = await call("agent_runs", { action: "inspect", id }, "stale-admission");
      assert.equal(runDetails(inspected).guidance?.at(-1)?.state, "stale");
      const text = inspected.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n");
      assert.ok(
        text.includes(`${runDetails(queued).command ?? ""}: stale`),
        "model sees the guidance command ID and its actual rejection state",
      );
      assert.match(text, /stale.*no new work was started/i);
      assert.match(text, /accepted.*not.*(publication|consumption)/i);
      assert.match(text, /pending.*not.*admitted/i);
      assert.match(text, /receipt.*(published|not observed)/i);
      assert.match(text, /exit.*(unknown|code)/i);
      if (runDetails(inspected).nativeReceipt === null) {
        assert.match(text, /Native completion receipt: not observed published/);
      } else {
        assert.ok(
          text.includes(
            `Native completion receipt: published (${runDetails(inspected).nativeReceipt ?? ""})`,
          ),
        );
      }
      assert.match(text, /Process exit: unknown; run completion does not imply process exit/);
    }
    const frozen = ["launch.json", "result.json", "output.txt"].map((name) =>
      fs.readFileSync(path.join(runDir(id), name)),
    );
    const oldPid = firstRequest().pid;
    const next = await call(
      "agent_runs",
      {
        action: "continue",
        id,
        prompt: "HOLD:replacement",
      },
      "replacement-launch",
    );
    assert.equal(next.isError, false, JSON.stringify(next));
    assert.notEqual(runDetails(next).id, id);
    await until(() => requests().some((r) => r.prompt === "HOLD:replacement"), "replacement ready");
    if (phase === "generation") {
      assert.notEqual(lastRequest().pid, oldPid);
      await until(
        () => fs.existsSync(path.join(root, "escalation-processed")),
        "old timer actually ran",
      );
      const live = await call(
        "agent_runs",
        { action: "inspect", id: runDetails(next).id },
        "after-old-timer",
      );
      assert.equal(
        runDetails(live).process?.live,
        true,
        "old timer cannot kill new actor generation",
      );
      assert.equal(runDetails(live).completed, false);
      assert.ok(stopped !== undefined, "expected the stopped receipt");
      assert.equal(
        readValidated(
          AdmissionSchema,
          path.join(runDir(id), "admissions", `${runDetails(stopped).stopRequest ?? ""}.json`),
        ).state,
        "stale",
      );
      assert.equal(
        readValidated(AdmissionSchema, path.join(runDir(id), "admissions/legacy-unbound-stop.json"))
          .state,
        "stale",
        "pre-upgrade unbound Stops cannot stop a replacement either",
      );
    }
    fs.writeFileSync(path.join(root, "release-replacement"), "release");
    const outcome = await settled(runDetails(next).id);
    assert.equal(runDetails(outcome).output?.text ?? "", "CHILD_LITERAL_RESULT:HOLD:replacement");
    assert.equal(
      runDetails(outcome).status,
      "completed",
      "old Stop must not mark successor stopped",
    );
    ["launch.json", "result.json", "output.txt"].forEach((name, index) =>
      assert.deepEqual(fs.readFileSync(path.join(runDir(id), name)), frozen[index]),
    );
    globalThis.setTimeout = originalTimeout;
  } else if (exposure !== undefined) {
    const launched = await call(
      "delegate",
      { prompt: "EXPOSURE_PROBE", model: "single-agent-fixture/literal-model" },
      "exposure-launch",
    );
    assert.equal(runDetails(await settled(launched)).status, "completed");
    probeCalled(exposure.declared);
  } else if (phase.startsWith("background-")) {
    // The selected SDK states the capability: official Pi has neither API.
    const hostWaits =
      typeof sdk.createBackgroundCommandExtension === "function" &&
      typeof Reflect.get(sdk.AgentSession.prototype, "getBackgroundWork") === "function";
    if (hostWaits) {
      await backgroundWork();
    } else if (phase === "background-job") {
      await withoutBackgroundWork();
    } else {
      fs.writeFileSync(path.join(root, "background-work-unsupported"), "");
    }
  } else if (phase === "lineage") {
    // A generated child carries its parent's native ID in both variables; nothing else boots.
    const lineage = (/** @type {string} */ rootId, /** @type {string} */ parentId) => ({
      PI_INTERCOM_ROOT_SESSION_ID: rootId,
      PI_INTERCOM_PARENT_SESSION_ID: parentId,
    });
    for (const malformed of [
      { PI_INTERCOM_ROOT_SESSION_ID: "lineage-native-id" },
      { PI_INTERCOM_PARENT_SESSION_ID: "lineage-native-id" },
      lineage("", ""),
      lineage("lineage-native-id", "other-native-id"),
      lineage(" lineage-native-id ", " lineage-native-id "),
      lineage(" lineage-native-id", "lineage-native-id"),
      lineage(" ", " "),
    ]) {
      const label = JSON.stringify(malformed);
      const packageLoader = new sdk.DefaultResourceLoader({
        cwd,
        agentDir,
        settingsManager: settings,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: [path.join(repo, "dist/index.js")],
      });
      Object.assign(process.env, malformed);
      try {
        await packageLoader.reload();
      } finally {
        delete process.env.PI_INTERCOM_ROOT_SESSION_ID;
        delete process.env.PI_INTERCOM_PARENT_SESSION_ID;
      }
      // The actor's bootstrap refuses any extension load error, so no delegation can follow.
      const loaded = packageLoader.getExtensions();
      assert.deepEqual(loaded.extensions, [], label);
      assert.equal(loaded.errors.length, 1, label);
      assert.match(
        loaded.errors[0]?.error ?? "",
        /Child launch requires identical, unpadded root and parent native session IDs\./,
        label,
      );
    }
  } else if (phase === "continuation") {
    manager.appendMessage({
      role: "user",
      content: "A literal inherited calibration result",
      timestamp: Date.now(),
    });
    manager.appendMessage({
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "earlier-call",
          name: "delegate",
          arguments: { prompt: "calibrate" },
        },
      ],
      provider: faux.getModel().provider,
      model: faux.getModel().id,
      api: faux.getModel().api,
      stopReason: "toolUse",
      timestamp: Date.now(),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
    manager.appendMessage({
      role: "toolResult",
      toolCallId: "earlier-call",
      toolName: "delegate",
      content: [{ type: "text", text: "CALIBRATION_7391" }],
      isError: false,
      timestamp: Date.now(),
    });
    session.refreshContext();
    const first = await settled(
      await call(
        "delegate",
        {
          prompt: "RECALL_LITERAL",
          model: "single-agent-fixture/literal-model",
          context: "fork",
        },
        "fork-calibration",
      ),
    );
    assert.equal(first.isError, false, JSON.stringify(first));
    assert.equal(runDetails(first).result?.status, "completed");
    assert.equal(runDetails(first).output?.text ?? "", "RECALLED_CALIBRATION_7391");
    const saved = readValidated(
      LaunchSchema,
      path.join(runDir(runDetails(first).id), "launch.json"),
    );
    const second = await call(
      "agent_runs",
      { action: "continue", id: runDetails(first).id, prompt: "HOLD:second" },
      "continue-one",
    );
    assert.notEqual(runDetails(second).id, runDetails(first).id);
    const requestFile = path.join(root, "requests.jsonl");
    for (const stage of ["prefix", "body"]) {
      await until(
        () => fs.existsSync(path.join(root, `request-${stage}`)),
        `native provider has written the request ${stage} without LF`,
      );
      const bytes = fs.readFileSync(requestFile, "utf8");
      const tail = bytes.slice(bytes.lastIndexOf("\n") + 1);
      if (stage === "prefix") {
        assert.throws(() => JSON.parse(tail), SyntaxError);
      } else {
        assert.equal(parseValidated(CommandRecordSchema, tail).prompt, "HOLD:second");
      }
      assert.deepEqual(
        requests().map((request) => request.prompt),
        ["RECALL_LITERAL"],
        "neither a partial nor a complete request body is published without LF",
      );
      fs.writeFileSync(path.join(root, `release-request-${stage}`), "release");
    }
    await until(
      () => requests().some((request) => request.prompt === "HOLD:second"),
      "continuation is in native provider",
    );
    const childPid = requestFor("HOLD:second").pid;
    const requestSize = fs.statSync(requestFile).size;
    fs.appendFileSync(requestFile, '{"invalid":\n');
    try {
      assert.throws(requests, SyntaxError, "malformed LF-published JSON is never hidden");
    } finally {
      fs.truncateSync(requestFile, requestSize);
    }
    process.kill(childPid, "SIGSTOP");
    let guidance;
    try {
      guidance = await call(
        "agent_runs",
        { action: "continue", id: runDetails(first).id, prompt: "GUIDANCE_LITERAL" },
        "continue-original",
      );
      const pending = await call(
        "agent_runs",
        { action: "inspect", id: runDetails(second).id },
        "guidance-pending-inspect",
      );
      const pendingText = pending.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n");
      assert.ok(pendingText.includes(`${runDetails(guidance).command ?? ""}: pending`));
      assert.match(pendingText, /pending.*not yet admitted/);
    } finally {
      process.kill(childPid, "SIGCONT");
    }
    assert.equal(runDetails(guidance).id, runDetails(second).id);
    assert.equal(runDetails(guidance).receipt, "guidance");
    assert.equal(runDetails(guidance).sessionId, saved.sessionId);
    assert.equal(runDetails(guidance).model, "single-agent-fixture/literal-model");
    const guidanceAdmission = path.join(
      runDir(runDetails(first).id),
      "admissions",
      `${runDetails(guidance).command ?? ""}.json`,
    );
    await until(
      () => fs.existsSync(guidanceAdmission),
      "actual actor admits live guidance before releasing held turn",
    );
    assert.equal(readValidated(AdmissionSchema, guidanceAdmission).state, "accepted");
    const accepted = await call(
      "agent_runs",
      { action: "inspect", id: runDetails(second).id },
      "guidance-accepted-inspect",
    );
    const acceptedText = accepted.content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("\n");
    assert.ok(acceptedText.includes(`${runDetails(guidance).command ?? ""}: accepted`));
    assert.match(
      acceptedText,
      /accepted.*queue admission, not journal publication or model consumption/,
    );
    const nextSaved = readValidated(
      LaunchSchema,
      path.join(runDir(runDetails(second).id), "launch.json"),
    );
    /** @type {(keyof typeof nextSaved)[]} */
    const fields = ["sessionId", "sessionFile", "provider", "model", "thinking", "context", "cwd"];
    for (const field of fields) {
      assert.deepEqual(nextSaved[field], saved[field]);
    }
    fs.writeFileSync(path.join(root, "release-second"), "release");
    await until(
      () => fs.existsSync(path.join(runDir(runDetails(second).id), "result.json")),
      "successor result publishes",
    );
    assert.equal(
      requests().some((request) => request.prompt === "GUIDANCE_LITERAL"),
      true,
    );
    assert.equal(
      fs.readFileSync(path.join(runDir(runDetails(second).id), "output.txt"), "utf8"),
      "CHILD_LITERAL_RESULT:GUIDANCE_LITERAL",
      "accepted guidance remains inside the tracked native turn outcome",
    );
    assert.equal(new Set(requests().map((request) => request.pid)).size, 1);
    const long = await settled(
      await call(
        "delegate",
        { prompt: "LONG_LITERAL", model: "single-agent-fixture/literal-model" },
        "long-output",
      ),
    );
    let output = runDetails(long).output?.text ?? "",
      offset = runDetails(long).output?.nextOffset;
    while (offset !== undefined) {
      // Each next page depends on the preceding native tool receipt's byte cursor.
      const page = await call(
        "agent_runs",
        { action: "inspect", id: runDetails(long).id, offset },
        `page-${offset}`,
      );
      output += runDetails(page).output?.text ?? "";
      offset = runDetails(page).output?.nextOffset;
    }
    assert.equal(output, "😀雪".repeat(20000) + "END_LITERAL");
    const failedLaunch = await call(
      "delegate",
      { prompt: "FAIL_LITERAL", model: "single-agent-fixture/literal-model" },
      "model-failure",
    );
    assert.equal(failedLaunch.isError, false, "the launch receipt is honest, not the outcome");
    const failure = await settled(failedLaunch);
    const failureDetails = runDetails(failure);
    assert.equal(failureDetails.result?.status, "failed");
    assert.equal(runDetails(failure).output?.text ?? "", "ERROR_PARTIAL_LITERAL");
    assert.equal(runDetails(failure).result?.error, "CONTROLLED_MODEL_FAILURE");
    // Completed run remains warm-resident and renders "idle (warm-resident)".
    const longInspect = await call(
      "agent_runs",
      { action: "inspect", id: runDetails(long).id.slice(0, 8) },
      "inspect-completed-prefix",
    );
    assert.equal(runDetails(longInspect).id, runDetails(long).id);
    if (runDetails(longInspect).process?.live === true) {
      const longText = longInspect.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n");
      assert.equal(runDetails(longInspect).process?.state, "idle (warm-resident)");
      assert.match(longText, /completed; admission admitted; idle \(warm-resident\)\./);
      assert.doesNotMatch(longText, /process live\./);
    }
    // Terminal failed run exits promptly rather than staying warm-resident for 5 minutes.
    const failedActor = readActorIdentity(runDir(failureDetails.id));
    await until(
      () =>
        fs.existsSync(path.join(runDir(failureDetails.id), `shutdown-${failedActor.token}.json`)) &&
        fs.existsSync(path.join(runDir(failureDetails.id), `exit-${failedActor.token}.json`)),
      "failed child actor writes shutdown and exit receipts promptly",
    );
    const failedInspect = await call(
      "agent_runs",
      { action: "inspect", id: failureDetails.id.slice(0, 8) },
      "inspect-failed-exited",
    );
    assert.equal(runDetails(failedInspect).process?.live, false);
    assert.equal(runDetails(failedInspect).process?.state, "exited");
    assert.equal(runDetails(failedInspect).process?.exitKnown, true);
    assert.match(
      completionNotice(failureDetails.id),
      /: failed\.[\s\S]*CONTROLLED_MODEL_FAILURE/,
      "the parent's completion notice carries the actual native failure",
    );
    const emitted = toolEnds.find((event) => event.toolCallId === "model-failure");
    assert.ok(
      emitted !== undefined && emitted.result !== undefined,
      "expected the emitted failure",
    );
    assert.deepEqual(emitted.result.content, failedLaunch.content);
    assert.deepEqual(emitted.result.details, failedLaunch.details);
    const reopenedEntry = sdk.SessionManager.open(manager.getSessionFile() ?? "")
      .getEntries()
      .filter(isToolResultEntry)
      .find((entry) => entry.message.toolCallId === "model-failure");
    assert.ok(reopenedEntry !== undefined, "expected the reopened failure receipt");
    const reopened = reopenedEntry.message;
    assert.equal(reopened.isError, emitted.isError);
    assert.deepEqual(reopened.content, emitted.result.content);
    assert.deepEqual(reopened.details, JSON.parse(JSON.stringify(emitted.result.details)));
    const nested = await settled(
      await call(
        "delegate",
        { prompt: "NESTED_LITERAL", model: "single-agent-fixture/literal-model" },
        "nested-policy",
      ),
    );
    assert.equal(nested.isError, false);
    assert.equal(
      readValidated(NestedResultSchema, path.join(root, "nested-result.json")).isError,
      true,
    );
    assert.equal(
      requests().some((request) => request.prompt === "UNAUTHORIZED_NESTED_CHILD"),
      false,
    );
    const foreign = sdk.SessionManager.create(cwd, path.join(root, "foreign"));
    assert.notEqual(foreign.getSessionId(), manager.getSessionId());
    fs.writeFileSync(
      path.join(root, "continuation-evidence.json"),
      JSON.stringify({
        entries: manager.getEntries(),
        requests: requests(),
        foreignId: foreign.getSessionId(),
      }),
    );
  } else {
    throw new Error(`Unknown phase ${phase}`);
  }
  assert.deepEqual(errors, []);
  assert.equal(networkRequests, 0);
} finally {
  try {
    await session.abort();
  } finally {
    await runtime.dispose();
  }
  fs.writeFileSync(
    path.join(root, `${phase}-evidence.json`),
    JSON.stringify({
      pid: process.pid,
      errors,
      networkRequests,
      entries: manager.getEntries(),
      requests: requests(),
    }),
  );
}
