import { contentText } from "./harness.mjs";
import { until } from "./process-observation.mjs";
import { ScriptInventorySchema, parseValidated, readValidated } from "./records.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { mock } from "node:test";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function malformedSibling(fixture) {
  const { LaunchSchema, call, requests, runDetails, runDir, runsTool, session, settled, write } =
    fixture;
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
    const { reporting } = await import("../../../src/agent/background-work.ts");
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
}

/** @param {Fixture} fixture */
export async function inspectSiblings(fixture) {
  const { call, runDetails, session, settled } = fixture;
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
}

/** @param {Fixture} fixture */
export async function verifyInventory(fixture) {
  const {
    agentDir,
    call,
    cwd,
    faux,
    fauxAssistantMessage,
    manager,
    repo,
    requests,
    root,
    runDetails,
    runDir,
    runsDetails,
    sdkRoot,
    session,
    settled,
  } = fixture;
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
        endedAt: index * 60_000,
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
    `inventory-${index} completed 00:${String(index).padStart(2, "0")}`;
  const columns = "running first, newest first; ended UTC; t=turns c=compactions";
  const model = "single-agent-fixture/literal-model";
  assert.equal(
    text,
    [
      `Runs 1-50/52: ${columns}`,
      model,
      `${heldId} running "held inventory" 0t $0.00`,
      "1970-01-01",
      ...Array.from({ length: 49 }, (_, position) => settledRow(50 - position)),
      "Next: agent_runs list offset=50",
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
    [`Runs 51-52/52: ${columns}`, model, "1970-01-01", settledRow(1), settledRow(0)].join("\n"),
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
}
