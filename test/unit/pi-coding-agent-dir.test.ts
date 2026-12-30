import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { getPiAgentDir, resolveAgentDir } from "../../src/pi-intercom/agent-dir.ts";

nodeTest("native agent directory follows dynamic environment overrides and home expansion", (t) => {
  const original = process.env["PI_CODING_AGENT_DIR"];
  t.after(() => {
    if (original === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = original;
    }
  });
  for (const [value, expected] of [
    ["/tmp/isolated-agent", "/tmp/isolated-agent"],
    ["~", os.homedir()],
    ["~/custom-agent-dir", path.join(os.homedir(), "custom-agent-dir")],
    ["", path.join(os.homedir(), ".pi", "agent")],
  ]) {
    process.env["PI_CODING_AGENT_DIR"] = value;
    assert.equal(getPiAgentDir(), expected);
  }
  delete process.env["PI_CODING_AGENT_DIR"];
  assert.equal(getPiAgentDir(), path.join(os.homedir(), ".pi", "agent"));
});

nodeTest(
  "resolveAgentDir prefers ctx.agentDir over event.agentDir and PI_CODING_AGENT_DIR",
  (t) => {
    const original = process.env["PI_CODING_AGENT_DIR"];
    t.after(() => {
      if (original === undefined) {
        delete process.env["PI_CODING_AGENT_DIR"];
      } else {
        process.env["PI_CODING_AGENT_DIR"] = original;
      }
    });
    const envDir = path.join(os.tmpdir(), "env-agent-dir");
    const eventDir = path.join(os.tmpdir(), "event-agent-dir");
    const ctxDir = path.join(os.tmpdir(), "ctx-agent-dir");
    process.env["PI_CODING_AGENT_DIR"] = envDir;
    assert.equal(resolveAgentDir({ cwd: process.cwd() }), path.resolve(envDir));
    assert.equal(
      resolveAgentDir({ cwd: process.cwd() }, { agentDir: eventDir }),
      path.resolve(eventDir),
    );
    assert.equal(
      resolveAgentDir({ cwd: process.cwd() }, { agentDir: "   " }),
      path.resolve(envDir),
    );
    const withCtxDir = { cwd: process.cwd(), agentDir: ctxDir };
    const withBlankCtxDir = { cwd: process.cwd(), agentDir: " " };
    assert.equal(resolveAgentDir(withCtxDir, { agentDir: eventDir }), path.resolve(ctxDir));
    assert.equal(resolveAgentDir(withBlankCtxDir, { agentDir: eventDir }), path.resolve(eventDir));
  },
);
