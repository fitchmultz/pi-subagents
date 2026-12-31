import { SeedSchema, parseValidated } from "./records.mjs";
import { exposureCases } from "./tool-exposure.mjs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

/**
 * Set up the isolated child environment before loading the selected host or its compiled extensions.
 * @param {string} root
 * @param {string} repo
 * @param {string} sdkRoot
 * @param {string} phase
 */
export function prepareFixture(root, repo, sdkRoot, phase) {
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
  const exposure = exposureCases[phase];
  const gate =
    phase === "early-guidance" ||
    phase === "stop-before-admission" ||
    phase.startsWith("startup-death");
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
        ...(["background-job", "background-guidance", "background-stop"].includes(phase)
          ? [path.join(repo, "test/fixtures/single-agent-run-lifecycle.mjs")]
          : []),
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
  const lostHints = configureChildObservations(phase);
  // `--no-session` parents: Pi keeps the native transcript only in memory and reports no session file.
  const sessionless = phase.endsWith("-sessionless");
  return { cwd, agentDir, sdkLink, exposure, lostHints, sessionless };
}

/** @param {string} phase */
function configureChildObservations(phase) {
  if (phase.startsWith("command-polling")) {
    process.env["SINGLE_AGENT_COMMAND_IO"] = "1";
  }
  if (phase === "bash-seed") {
    process.env["SINGLE_AGENT_COMMAND_IO"] = "1";
    process.env["SINGLE_AGENT_PARENT_EOF"] = "1";
  }
  if (phase === "usage") {
    process.env["SINGLE_AGENT_JOURNAL_IO"] = "1";
  }
  if (phase === "usage" || phase === "background-job") {
    process.env["SINGLE_AGENT_DROP_HINTS"] = "1";
  }
  if (phase.startsWith("park")) {
    process.env["SINGLE_AGENT_PARK_CLOCK"] = phase;
  }
  // Every native change notification is lost: only bounded recovery can observe publication.
  const lostHints = { watches: 0 };
  if (phase === "dropped-hints") {
    process.env["SINGLE_AGENT_DROP_HINTS"] = "1";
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
  return lostHints;
}

/** @param {string} root */
export function readSeed(root) {
  const seedFile = path.join(root, "seed.json");
  const seed = fs.existsSync(seedFile)
    ? parseValidated(SeedSchema, fs.readFileSync(seedFile, "utf8"))
    : undefined;
  return { seed, seedFile };
}
