import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { childRuntime } from "../../src/agent/child-runtime.ts";
import { loadSDK, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { writeEditorFixtureExtension } from "../support/child-runtime-read-only.ts";

nodeTest(
  "writable and fork launches skip sessionManager.getEntries and read-only fresh defers images",
  async (t) => {
    const cases = [
      { context: "fresh" as const, readOnly: false, expectDeferred: false },
      { context: "fork" as const, readOnly: false, expectDeferred: false },
      { context: "fork" as const, readOnly: true, expectDeferred: false },
      { context: "fresh" as const, readOnly: true, expectDeferred: true },
    ];
    for (const { context, readOnly, expectDeferred } of cases) {
      const label = `${context}-${readOnly ? "ro" : "rw"}`;
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-no-entries-${label}-`));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const cwd = path.join(root, "cwd");
      const agentDir = path.join(root, "agent");
      const extDir = path.join(agentDir, "extensions");
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(extDir, { recursive: true });
      const sdkRoot = packageRoot();
      const sdk = await loadSDK(sdkRoot);
      const logFile = path.join(root, "declared.jsonl");
      writeEditorFixtureExtension(path.join(extDir, "editor-fixture.js"), sdkRoot, logFile);
      const sessionFile = path.join(root, "child.jsonl");
      const manager = sdk.SessionManager.create(cwd, root);
      const header = manager.getHeader();
      assert.ok(header !== null);
      fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, "utf8");
      const reopened = sdk.SessionManager.open(sessionFile);
      const originalGetEntries = reopened.getEntries.bind(reopened);
      const getEntriesArgs: unknown[][] = [];
      Reflect.set(reopened, "getEntries", (...args: unknown[]): unknown => {
        getEntriesArgs.push(args);
        const entries: unknown = Reflect.apply(originalGetEntries, reopened, args);
        return entries;
      });
      const originalCreateFromServices = sdk.createAgentSessionFromServices;
      let callsBeforeSession: unknown[][] = [];
      const runtime = await sdk.createAgentSessionRuntime(
        async (params) => {
          const patchedSdk = {
            ...sdk,
            createAgentSessionFromServices: async (
              options: Parameters<typeof originalCreateFromServices>[0],
            ) => {
              callsBeforeSession = [...getEntriesArgs];
              return await originalCreateFromServices(options);
            },
          };
          const inner = childRuntime(
            patchedSdk,
            {
              ...usageLaunch(sessionFile),
              cwd,
              agentDir,
              sdk: sdkRoot,
              entry: runtimeEntry(),
              sessionId: reopened.getSessionId(),
              context,
              readOnly,
              provider: "ro-schema-fixture",
              model: "test-model",
              thinking: "off",
              trusted: true,
            },
            {
              directory: root,
              token: `tok-${label}`,
              saved: undefined,
              started: () => undefined,
              tool: () => undefined,
            },
          );
          return await inner(params);
        },
        { cwd, agentDir, sessionManager: reopened },
      );
      t.after(() => runtime.dispose());
      if (expectDeferred) {
        assert.ok(
          callsBeforeSession.length > 0 &&
            callsBeforeSession.every(
              (args) =>
                typeof args[0] === "object" &&
                args[0] !== null &&
                "images" in args[0] &&
                args[0].images === "defer",
            ),
          `${label} must call getEntries({ images: "defer" }), got ${JSON.stringify(callsBeforeSession)}`,
        );
      } else {
        assert.equal(
          callsBeforeSession.length,
          0,
          `${label} must not call getEntries() before createAgentSessionFromServices`,
        );
      }
    }
  },
);
