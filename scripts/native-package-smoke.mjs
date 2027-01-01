// Runtime-only package probe: selected native SDK/CLI, real packed actor and private broker.
import assert from "node:assert/strict";
import { execFile as execFileCallback } from "node:child_process";
import { promisify } from "node:util";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { hostCli, hostIndex, hostRoot } from "./compat-host.mjs";
import { SmokeProcesses } from "./real-pi-processes.mjs";
import { isolatedSmokeEnv } from "./smoke-env.mjs";
import { errorMessage, hasErrorCode, isRecord, isUnknownArray } from "../src/shared/unknown.ts";
import { raceWithAbort } from "./process-cancellation.mjs";
import { isContextTarget } from "../src/pi-intercom/types.ts";

/** @type {(file: string, args: readonly string[], options: import("node:child_process").ExecFileOptions) => Promise<{ stdout: string, stderr: string }>} */
const execFile = promisify(execFileCallback);

function jsonRecords(/** @type {string} */ file) {
  return readFileSync(file, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => {
      /** @type {unknown} */ const entry = JSON.parse(line);
      assert.ok(isRecord(entry));
      return entry;
    });
}

function containsText(/** @type {unknown} */ content, /** @type {string} */ text) {
  return isUnknownArray(content) && content.some((part) => isRecord(part) && part["text"] === text);
}

/**
 * Assert the child journal records its native tool result and completion entry.
 * @param {string} sessionFile
 * @param {string | undefined} terminalEntryId
 * @param {string} completionText
 */
function assertChildJournal(sessionFile, terminalEntryId, completionText) {
  const childEntries = jsonRecords(sessionFile);
  assert.ok(
    childEntries.some(
      (entry) =>
        entry["type"] === "message" &&
        isRecord(entry["message"]) &&
        entry["message"]["role"] === "toolResult" &&
        entry["message"]["toolName"] === "packed_probe" &&
        containsText(entry["message"]["content"], "PACKED_TOOL_RESULT"),
    ),
    "actual child journal contains its native tool result",
  );
  assert.ok(
    childEntries.some(
      (entry) =>
        entry["id"] === terminalEntryId &&
        entry["type"] === "message" &&
        isRecord(entry["message"]) &&
        entry["message"]["role"] === "assistant" &&
        containsText(entry["message"]["content"], completionText),
    ),
    "completion references an actually published child assistant entry",
  );
}

/**
 * Assert the recorded observations show the expected broker conversation shape.
 * @param {string} observations
 */
function assertObservations(observations) {
  const observed = jsonRecords(observations);
  const matches = (/** @type {(item: Record<string, unknown>) => boolean} */ predicate) =>
    observed.filter(predicate).length;
  assert.equal(
    matches((item) => item["child"] === true && item["modelBound"] === true),
    1,
  );
  assert.equal(
    matches((item) => item["child"] === true && item["toolExecuted"] === true),
    1,
  );
  assert.equal(
    matches(
      (item) => item["child"] === true && item["consumedResult"] === true && item["calls"] === 2,
    ),
    1,
  );
  assert.equal(
    matches(
      (item) => item["child"] !== true && item["consumedResult"] === true && item["calls"] === 2,
    ),
    1,
  );
  assert.equal(
    matches(
      (item) =>
        item["child"] !== true && item["consumedCompletion"] === true && item["calls"] === 3,
    ),
    1,
    "the parent is resumed exactly once by the native completion notification",
  );
  assert.equal(
    observed.some((item) => item["networkAttempt"] === true),
    false,
  );
}

/**
 * @param {import("@earendil-works/pi-coding-agent").AgentSession} actor
 * @param {readonly import("@earendil-works/pi-coding-agent").AgentSessionEvent[]} events
 * @param {AbortSignal} signal
 */
async function waitForActorCompletion(actor, events, signal) {
  while (actor.getLastAssistantText() !== "PACKED_PARENT_COMPLETE") {
    const last = events.findLast((event) => event.type === "message_end");
    if (last?.message.role === "assistant" && last.message.stopReason === "error") {
      throw new Error(last.message.errorMessage ?? "Native package smoke assistant failed");
    }
    // Observe the native completion notification turn, not a fixed delay.
    await delay(25, undefined, { signal });
  }
  await raceWithAbort(signal, () => actor.waitForIdle());
}

async function shutdownSession(
  /** @type {import("@earendil-works/pi-coding-agent").AgentSession} */ session,
) {
  const timeout = new AbortController();
  const deadline = delay(5_000, undefined, { signal: timeout.signal }).then(() => {
    timeout.abort();
    throw new Error("Native package smoke session shutdown timed out after 5000ms");
  });
  const shutdown = async () => {
    try {
      await session.abort();
      timeout.signal.throwIfAborted();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      if (!timeout.signal.aborted) {
        await Promise.try(session.dispose.bind(session));
      }
    }
  };
  try {
    await Promise.race([shutdown(), deadline]);
  } finally {
    timeout.abort();
  }
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node scripts/native-package-smoke.mjs [package-root] [--cli-only | consumer-directory consumer-script]\n\nLoad the single compiled entry using the selected native host. Exercise all three eager package tools and a real actor prompt/toolResult/completion with a credential-free provider, then verify bundled CLI startup and shutdown. No paid model calls.\nExit codes: 0 passed; 1 native execution or cleanup failed.",
  );
  process.exit(0);
}

const packageRoot = realpathSync(resolve(process.argv[2] ?? "."));
const consumerDir = process.argv[3];
const consumerScript = process.argv[4];
/** @type {import("@earendil-works/pi-coding-agent").AgentSession | undefined} */ let session;
/** @type {SmokeProcesses | undefined} */ let processes;
/** @type {Promise<unknown> | undefined} */ let brokerRun;
let cliStopped = true;
const cancellation = new AbortController();
const cancel = (/** @type {NodeJS.Signals} */ signal) => {
  cancellation.abort(new Error(`Cancelled by ${signal}`));
  process.exitCode = 1;
  session?.abort().catch((/** @type {unknown} */ error) => {
    console.error(
      `[native-package-smoke] session abort failed: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
    );
  });
};
// The nested consumer creates Unix sockets; macOS TMPDIR can exhaust their path limit.
const root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "ps-native-"));
try {
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  const smokeEnv = isolatedSmokeEnv({
    home: root,
    agentDir,
    runtimeDir: join(root, "ic"),
    path: process.env["PATH"] ?? "",
    extra: {
      PI_PACKAGE_DIR: hostRoot,
      ...(consumerScript !== undefined ? { PI_SMOKE_EXPECT_STEER: "1" } : {}),
    },
  });
  for (const key of Object.keys(smokeEnv)) {
    if (/(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|API_KEY)/.test(key)) {
      delete smokeEnv[key];
    }
  }
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(smokeEnv, key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, smokeEnv);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, cancel);
  }
  let networkAttempts = 0;
  globalThis.fetch = async () => {
    networkAttempts++;
    throw new Error("Native package smoke forbids all network requests");
  };
  const expectedTools = ["agent_runs", "delegate", "intercom"];
  const prompt =
    "Return exactly PACKED_NATIVE_COMPLETE after calling packed_probe once with value native-tool-input. No other tools.";
  const observations = join(root, "provider.jsonl");
  const hostRequire = createRequire(hostIndex);
  writeFileSync(
    join(agentDir, "extensions", "provider.js"),
    `
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as ai from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-ai"))};
import { Type } from ${JSON.stringify(pathToFileURL(hostRequire.resolve("typebox")).href)};
const { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools, projectUserMessage } = ai;
const childPrompt = ${JSON.stringify(prompt)};
const projectsSenders = typeof projectUserMessage === "function";
export default function(pi) {
  const parent = process.env.PI_INTERCOM_PARENT_SESSION_ID;
  const child = Boolean(parent);
  const faux = fauxProvider({ provider: "packed-probe", models: [{ id: "native" }], tokensPerSecond: 1000000 });
  const observe = (value) => appendFileSync(${JSON.stringify(observations)}, JSON.stringify({ child, pid: process.pid, ...value }) + "\\n");
  globalThis.fetch = async () => { observe({ networkAttempt: true }); throw new Error("Native package smoke forbids all network requests"); };
  pi.on("session_start", (_event, ctx) => {
    assert.equal(ctx.model?.provider, "packed-probe");
    assert.equal(ctx.model?.id, "native");
    if (child) {
      const launch = JSON.parse(readFileSync(join(dirname(ctx.sessionManager.getSessionFile()), "launch.json"), "utf8"));
      assert.equal(launch.provider, "packed-probe");
      assert.equal(launch.model, "native");
      assert.equal(launch.sdk, ${JSON.stringify(hostRoot)});
      assert.equal(launch.entry, ${JSON.stringify(join(packageRoot, "dist/index.js"))});
      observe({ modelBound: true });
    }
  });
  if (child) {
    pi.registerTool({ name: "packed_probe", label: "Packed probe", description: "Native package smoke only", parameters: Type.Object({ value: Type.String() }),
      async execute(_id, input) {
        assert.equal(input.value, "native-tool-input");
        observe({ toolExecuted: true });
        return { content: [{ type: "text", text: "PACKED_TOOL_RESULT" }], details: { native: true } };
      }
    });
  }
  faux.setResponses([
    (context, _options, _state, model) => {
      assert.equal(model.provider, "packed-probe");
      assert.equal(model.id, "native");
      const tools = getCurrentTools(context.messages).map(tool => tool.name);
      if (child) {
        assert.equal(tools.includes("delegate"), false);
        assert.equal(tools.includes("agent_runs"), false);
        assert.ok(tools.includes("intercom"));
        const user = context.messages.findLast(message => message.role === "user");
        assert.ok(user, "child model request contains its delegated user message");
        const expected = projectsSenders
          ? "[parent:" + parent + "] " + childPrompt + " [/parent]"
          : childPrompt;
        assert.equal(typeof user.content === "string" ? user.content : user.content.map(part => part.text ?? "").join(""), expected);
      } else {
        assert.deepEqual([...tools].sort(), ${JSON.stringify(expectedTools)});
      }
      observe({ tools, requested: true });
      return fauxAssistantMessage(fauxToolCall(child ? "packed_probe" : "delegate", child ? { value: "native-tool-input" } : { prompt: childPrompt, name: "packed-native" }), { stopReason: "toolUse" });
    },
    (context) => {
      const result = context.messages.findLast(message => message.role === "toolResult");
      assert.equal(result?.isError ?? false, false);
      assert.equal(result?.toolName, child ? "packed_probe" : "delegate");
      // The parent gets only an honest launch receipt; the child's outcome arrives later.
      assert.ok(result.content.some(part => part.type === "text" && (child ? part.text.includes("PACKED_TOOL_RESULT") : part.text.includes('"receipt":"launch"') && !part.text.includes("PACKED_NATIVE_COMPLETE"))));
      observe({ consumedResult: true, calls: faux.state.callCount });
      return fauxAssistantMessage(child ? "PACKED_NATIVE_COMPLETE" : "PACKED_LAUNCH_RECEIPT_SEEN");
    },
    ...(child ? [] : [(context) => {
      const notice = context.messages.at(-1);
      let text = typeof notice.content === "string" ? notice.content : notice.content.map(part => part.text ?? "").join("");
      if (projectsSenders) {
        const open = "[agent:packed-native] ";
        const close = " [/agent]";
        assert.ok(text.startsWith(open) && text.endsWith(close), text);
        text = text.slice(open.length, -close.length);
      }
      assert.match(text, /: completed\\. Name: "packed-native"\\. \\[\\d+ turns?, \\d+ compactions?, \\$\\d+\\.\\d{2}\\] For review\\.\\nPACKED_NATIVE_COMPLETE(?:\\n|$)/, text);
      observe({ consumedCompletion: true, calls: faux.state.callCount });
      return fauxAssistantMessage("PACKED_PARENT_COMPLETE");
    }, ...(process.env.PI_SMOKE_EXPECT_STEER === "1" ? [(context) => {
      const steered = context.messages.at(-1);
      const text = typeof steered.content === "string" ? steered.content : steered.content.map(part => part.text ?? "").join("");
      assert.ok(text.includes("Original sender"), text);
      observe({ consumedSteer: true, calls: faux.state.callCount });
      return fauxAssistantMessage("PACKED_STEERED_INTERCOM_SEEN");
    }] : [])])
  ]);
  pi.registerProvider(faux.provider);
}
`,
  );
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      packages: [packageRoot],
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
  );
  // compat-host verifies this specifier resolves to the selected native graph.
  const sdk = await import("@earendil-works/pi-coding-agent");
  const ai = await import("@earendil-works/pi-ai");
  const selected = ai.fauxProvider({ provider: "packed-probe", models: [{ id: "native" }] });
  processes = new SmokeProcesses({
    cwd: root,
    env: process.env,
    root,
    timeoutMs: 60_000,
    signal: cancellation.signal,
  });
  /** @type {unknown} */ let brokerError;
  /** @type {import("@earendil-works/pi-coding-agent").EventBus | undefined} */ let intercomEvents;
  brokerRun = processes
    .run("private broker", process.execPath, [
      join(packageRoot, "dist/pi-intercom/broker/broker.js"),
    ])
    .catch((/** @type {unknown} */ error) => {
      brokerError = error;
    });
  const brokerReadinessMessage = () => {
    if (brokerError === undefined) {
      return "Private broker did not publish readiness";
    }
    return brokerError instanceof Error ? brokerError.message : JSON.stringify(brokerError);
  };
  const runtimeDir = process.env["PI_INTERCOM_RUNTIME_DIR"];
  if (runtimeDir === undefined) {
    throw new Error("PI_INTERCOM_RUNTIME_DIR is required");
  }
  /** @param {import("@earendil-works/pi-coding-agent").AgentSessionEvent[]} events */
  function launchId(events) {
    const starts = events.filter(
      (event) => event.type === "tool_execution_start" && event.toolName === "delegate",
    );
    assert.equal(starts.length, 1, "one real native delegate call, no fabricated wire events");
    const receipt = events.find(
      (event) => event.type === "tool_execution_end" && event.toolName === "delegate",
    );
    assert.ok(receipt?.type === "tool_execution_end" && !receipt.isError, JSON.stringify(receipt));
    /** @type {unknown} */ const launchResult = receipt.result;
    assert.ok(isRecord(launchResult) && isRecord(launchResult["details"]));
    assert.equal(launchResult["details"]["receipt"], "launch");
    assert.ok(typeof launchResult["details"]["id"] === "string");
    return launchResult["details"]["id"];
  }

  /** @param {unknown} run */
  function assertRun(run) {
    assert.ok(isRecord(run) && isRecord(run["output"]) && typeof run["sessionFile"] === "string");
    assert.equal(run["status"], "completed");
    assert.equal(run["output"]["text"], "PACKED_NATIVE_COMPLETE");
    assert.ok(run["result"] === undefined || isRecord(run["result"]));
    const terminalEntryId = run["result"]?.["terminalEntryId"];
    assert.ok(terminalEntryId === undefined || typeof terminalEntryId === "string");
    assertChildJournal(run["sessionFile"], terminalEntryId, "PACKED_NATIVE_COMPLETE");
  }

  /** @param {string} runtime */
  async function verifyActor(runtime) {
    cancellation.signal.throwIfAborted();
    const settingsManager = sdk.SettingsManager.create(root, agentDir, { projectTrusted: true });
    const loader = new sdk.DefaultResourceLoader({
      cwd: root,
      agentDir,
      settingsManager,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      extensionFactories:
        consumerScript !== undefined
          ? [
              (/** @type {import("@earendil-works/pi-coding-agent").ExtensionAPI} */ pi) => {
                intercomEvents = pi.events;
              },
            ]
          : [],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    assert.deepEqual(loader.getExtensions().warnings ?? [], []);
    assert.equal(
      loader.getExtensions().extensions.length,
      consumerScript !== undefined ? 3 : 2,
      "one package entry plus credential-free provider and optional client observer fixtures",
    );
    const modelRuntime = await sdk.ModelRuntime.create({
      credentials: new ai.InMemoryCredentialStore(),
      refreshOnCreate: false,
      modelsPath: null,
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    modelRuntime.registerNativeProvider(selected.provider);
    session = (
      await sdk.createAgentSession({
        cwd: root,
        agentDir,
        settingsManager,
        resourceLoader: loader,
        modelRuntime,
        model: selected.getModel(),
        thinkingLevel: "off",
        sessionManager: sdk.SessionManager.create(root, join(root, "sessions")),
        noTools: "builtin",
      })
    ).session;
    /** @type {unknown[]} */ const errors = [];
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
    assert.deepEqual(
      [...session.getActiveToolNames()].sort(),
      expectedTools,
      "exactly three eager package tools",
    );
    const execute = (/** @type {string} */ name, /** @type {Record<string, unknown>} */ input) => {
      assert.ok(session !== undefined, "expected a created agent session");
      const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
      assert.ok(tool !== undefined, `expected the ${name} package tool`);
      return tool.execute(`probe-${name}`, input, new AbortController().signal);
    };
    const status = await execute("intercom", { action: "status" });
    assert.match(JSON.stringify(status.content), /Connected: Yes/);
    const runs = await execute("agent_runs", { action: "list" });
    /** @type {unknown} */ const listDetails = runs.details;
    assert.ok(isRecord(listDetails));
    assert.equal(listDetails["total"], 0);
    assert.equal(session.model?.provider, "packed-probe");
    assert.equal(session.model.id, "native");
    /** @type {import("@earendil-works/pi-coding-agent").AgentSessionEvent[]} */ const events = [];
    session.subscribe((event) => {
      events.push(event);
    });
    const watchdog = setTimeout(() => {
      cancellation.abort(new Error("Native package actor timed out after 30000ms"));
      // Interrupt a stuck turn, retaining abort failures in the smoke's error evidence.
      session?.abort().catch((/** @type {unknown} */ error) => {
        errors.push(error);
      });
    }, 30_000);
    const relevantEvents = () =>
      events.filter(
        (event) =>
          (event.type === "message_end" && event.message.role === "assistant") ||
          event.type === "tool_execution_end",
      );

    const actor = session;
    try {
      await raceWithAbort(cancellation.signal, () =>
        actor.prompt("Exercise the packed native delegate.", { expandPromptTemplates: false }),
      );
      await raceWithAbort(cancellation.signal, () => actor.waitForIdle());
      assert.equal(
        actor.getLastAssistantText(),
        "PACKED_LAUNCH_RECEIPT_SEEN",
        JSON.stringify({ errors, messages: relevantEvents() }),
      );
      await waitForActorCompletion(actor, events, cancellation.signal);
    } finally {
      clearTimeout(watchdog);
    }
    assert.equal(
      session.getLastAssistantText(),
      "PACKED_PARENT_COMPLETE",
      JSON.stringify({ errors, messages: relevantEvents() }),
    );
    const id = launchId(events);
    assertRun((await execute("agent_runs", { action: "inspect", id })).details);
    assertObservations(observations);
    assert.equal(networkAttempts, 0);
    assert.deepEqual(errors, []);

    if (consumerScript !== undefined) {
      assert.ok(intercomEvents !== undefined, "expected the consumer observer extension");
      assert.ok(consumerDir !== undefined, "expected the consumer script directory argument");
      /** @type {unknown} */ let target;
      intercomEvents.emit("pi-intercom:context-query", {
        version: 1,
        respond: (/** @type {unknown} */ snapshot) => {
          target = snapshot;
        },
      });
      assert.ok(isRecord(target) && target["connected"] === true && isContextTarget(target));
      const guard = {
        rootSessionId: target.rootSessionId,
        peerId: target.peerId,
        incarnation: target.incarnation,
        applicationGuard: "package-consent-1",
      };
      /** @type {unknown} */ let consent;
      intercomEvents.emit("pi-intercom:application-guard", {
        version: 1,
        target: guard,
        revision: guard.applicationGuard,
        respond: (/** @type {unknown} */ result) => {
          consent = result;
        },
      });
      assert.ok(isRecord(consent), "the consumer answered the guard query");
      assert.equal(consent["applicationGuard"], guard.applicationGuard);
      const consumerHome = join(root, "consumer-home");
      mkdirSync(consumerHome);
      const brokerPid = Number(readFileSync(join(runtime, "broker.pid"), "utf8").split("\n")[0]);
      assert.ok(
        Number.isSafeInteger(brokerPid) && brokerPid > 1 && brokerPid !== process.pid,
        `Invalid fixture broker PID: ${brokerPid}`,
      );
      const consumerOptions = {
        cwd: consumerDir,
        env: {
          HOME: consumerHome,
          PATH: process.env["PATH"],
          PI_CODING_AGENT_DIR: join(consumerHome, "agent"),
          PI_INTERCOM_RUNTIME_DIR: runtime,
          S3_ROOT: guard.rootSessionId,
          S3_PEER: guard.peerId,
          S3_INCARNATION: guard.incarnation,
          S3_GUARD: guard.applicationGuard,
          S3_BROKER_PID: String(brokerPid),
        },
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      };
      const turns = events.filter((event) => event.type === "turn_start").length;
      let consumerFailed = false;
      try {
        const { stdout, stderr } = await execFile(
          process.execPath,
          [
            "--permission",
            "--allow-fs-read=*",
            "--allow-fs-write=*",
            ...(process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : []),
            "--input-type=module-typescript",
            "-e",
            readFileSync(consumerScript, "utf8"),
          ],
          consumerOptions,
        );
        process.stdout.write(stdout);
        process.stderr.write(stderr);
        await raceWithAbort(cancellation.signal, () => actor.waitForIdle());
        assert.equal(events.filter((event) => event.type === "turn_start").length, turns + 1);
        assert.equal(session.getLastAssistantText(), "PACKED_STEERED_INTERCOM_SEEN");
      } catch (error) {
        consumerFailed = true;
        throw error;
      } finally {
        // The consumer's failure/timeout must never leave this fixture's broker stopped.
        resumeBroker(brokerPid, consumerFailed);
      }
    }
  }
  const deadline = Date.now() + 10_000;
  while (!existsSync(join(runtimeDir, "broker.pid"))) {
    cancellation.signal.throwIfAborted();
    assert.ok(brokerError === undefined && Date.now() < deadline, brokerReadinessMessage());
    // Observe the broker's publication, not a sleep-based startup assumption.
    await delay(25);
  }
  if (consumerDir !== "--cli-only") {
    await verifyActor(runtimeDir);
  }

  const marker = join(root, "cli.json");
  const observer = join(root, "observer.mjs");
  writeFileSync(
    observer,
    `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import * as PiSDK from "@earendil-works/pi-coding-agent";
import { delegateSchema, runsSchema } from ${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/tool-schemas.js")).href)};
import { intercomSchema } from ${JSON.stringify(pathToFileURL(join(packageRoot, "dist/pi-intercom/tool-schemas.js")).href)};
import { loadSDK, packageRoot as selectedRoot } from ${JSON.stringify(pathToFileURL(join(packageRoot, "dist/agent/host.js")).href)};
export default function(pi) {
  // Production-only installs have no package-local typebox; registerTool() schemas load through
  // Pi's aliased/virtual typebox while internal validation runs on @earendil-works/pi-schema.
  assert.equal(delegateSchema.type, "object");
  assert.equal(runsSchema.type, "object");
  assert.equal(intercomSchema.type, "object");
  pi.on("session_start", async (_event, ctx) => {
    // Delegation, /agents and parked history load the SDK through this adapter. Jiti wraps
    // each importer's namespace, so compare the session class delegation constructs.
    const sdkReused = (await loadSDK(selectedRoot())).SessionManager === PiSDK.SessionManager;
    writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ tools: pi.getActiveTools(), sdkReused }));
    ctx.shutdown();
  });
}`,
  );
  /** @type {typeof process.env} */ const cliEnv = {
    ...process.env,
    PATH:
      process.platform === "android" ? `${dirname(process.execPath)}:/system/bin` : "/usr/bin:/bin",
  };
  delete cliEnv["PI_PACKAGE_DIR"];
  const cliProcesses = new SmokeProcesses({
    cwd: root,
    env: cliEnv,
    root,
    timeoutMs: 30_000,
    signal: cancellation.signal,
  });
  cliStopped = false;
  try {
    const output = await cliProcesses.run(
      "bundled RPC CLI",
      process.execPath,
      [
        hostCli,
        "--mode",
        "rpc",
        "--no-session",
        "-ne",
        "-ns",
        "-np",
        "-nc",
        "--no-themes",
        "--approve",
        "--tools",
        "delegate,agent_runs,intercom",
        "-e",
        packageRoot,
        "-e",
        observer,
      ],
      "",
    );
    assert.doesNotMatch(output, /Failed to load extension|ERR_INTERNAL_ASSERTION|Extension error/);
    /** @type {unknown} */ const cli = JSON.parse(readFileSync(marker, "utf8"));
    assert.ok(isRecord(cli) && isUnknownArray(cli["tools"]));
    assert.ok(cli["tools"].every((tool) => typeof tool === "string"));
    assert.deepEqual([...cli["tools"]].sort(), expectedTools);
    if (!existsSync(join(packageRoot, "node_modules/@earendil-works/pi-coding-agent"))) {
      assert.equal(cli["sdkReused"], true, "production-only installs reuse Pi's loaded SDK");
    }
  } finally {
    await cliProcesses.stop();
    cliStopped = true;
  }

  console.log(
    consumerDir === "--cli-only"
      ? "[native-package-smoke] selected-host bundled CLI passed"
      : "[native-package-smoke] one entry, eager tools, native actor, journal, completion and bundled CLI passed (local faux provider, zero paid/network model calls)",
  );
} finally {
  try {
    if (session) {
      await shutdownSession(session);
    }
  } finally {
    let stopped = false;
    try {
      await processes?.stop();
      stopped = true;
      await brokerRun;
    } finally {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
        process.off(signal, cancel);
      }
      if (stopped && cliStopped) {
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
}

function resumeBroker(/** @type {number} */ pid, /** @type {boolean} */ consumerFailed) {
  try {
    process.kill(pid, "SIGCONT");
  } catch (error) {
    if (!hasErrorCode(error, "ESRCH")) {
      if (!consumerFailed) {
        throw error;
      }
      console.error(
        `[native-package-smoke] could not resume broker ${pid}: ${errorMessage(error)}`,
      );
    }
  }
}
