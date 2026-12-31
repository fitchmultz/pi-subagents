import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { runtimeEntry } from "../../src/agent/host.ts";
import { write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { until, waitForCompletionTurn } from "../support/agent-observe-integration.ts";
import { createObserveTuiSession } from "../support/agent-observe-tui.ts";
import { assertDefined, record } from "../support/assertions.ts";

const providerFile = path.resolve("test/fixtures/agent-observe-provider.ts");

function requests(root: string): number {
  const file = path.join(root, "requests.jsonl");
  if (!fs.existsSync(file)) {
    return 0;
  }
  const raw = fs.readFileSync(file, "utf8").trim();
  return raw === "" ? 0 : raw.split("\n").length;
}

function actorExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

async function cleanupActors(root: string): Promise<void> {
  const file = path.join(root, "sessions.jsonl");
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  const entries = raw === "" ? [] : raw.split("\n");
  const pids = entries
    .map((line) => record(JSON.parse(line)))
    .filter((entry) => entry["child"] === true)
    .map((entry) => {
      assert.ok(typeof entry["pid"] === "number");
      return entry["pid"];
    });
  await until(
    () => pids.every(actorExited),
    "actual owned native actors exit after attachment shutdown",
  );
  fs.rmSync(root, { recursive: true, force: true });
}

nodeTest(
  "custom message cards render collapsed Markdown previews, toggle independently and globally via Ctrl+O, and preserve saved content",
  { timeout: 30000 },
  async (t) => {
    const session = await createObserveTuiSession(t, {
      prefix: "observer-cards-",
      providerName: "observe-fixture",
      observerMode: "extension",
      additionalExtensionPaths: [providerFile],
      extraEnv: (root) => ({ OBSERVE_TEST_ROOT: root, OBSERVE_TEST_CONTEXT: "fresh" }),
    });
    const { root, terminal, runtime, lines, sendCommand } = session;
    const screen = session.screen();
    terminal.setSize(120, 60);

    const before = requests(root);
    await sendCommand("/observer-cards");
    await until(
      () => lines().some((line) => line.includes("intercom_message")),
      "native custom cards have rendered",
    );
    const collapsed = lines().join("\n");
    assert.match(collapsed, /agent-completion/);
    assert.match(collapsed, /subagent-notify/);
    assert.match(collapsed, /subagent-human-message/);
    assert.match(collapsed, /CARD_START/);
    assert.doesNotMatch(collapsed, /\*\*CARD_START\*\*/, "collapsed Markdown stays rendered");
    assert.doesNotMatch(collapsed, /CARD_END/, "long custom cards start collapsed");

    terminal.click(screen, "[intercom_message]");
    await until(
      () =>
        lines().some((line) => line.includes("CARD_END")) &&
        lines().some(
          (line) => line.includes("[intercom_message]") && line.includes("to collapse"),
        ) &&
        lines().some(
          (line) => line.includes("[subagent-human-message]") && line.includes("to expand"),
        ),
      "clicking one custom card expands only that card",
    );
    terminal.click(screen, "to collapse", "[intercom_message]");
    await until(
      () =>
        lines().some((line) => line.includes("CARD_START")) &&
        !lines().some((line) => line.includes("CARD_END")) &&
        lines().some((line) => line.includes("[intercom_message]") && line.includes("to expand")),
      "clicking the expanded custom card collapses only that card",
    );
    terminal.click(screen, "[intercom_message]");
    await until(
      () => lines().some((line) => line.includes("CARD_END")),
      "clicking custom card re-expands it before global Ctrl+O",
    );

    terminal.send("\x0f");
    await until(
      () =>
        lines().some((line) => line.includes("CARD_END")) &&
        lines().some(
          (line) => line.includes("[subagent-human-message]") && line.includes("to collapse"),
        ),
      "native Ctrl+O expands full card content",
    );
    terminal.send("\x0f");
    await until(
      () =>
        lines().some((line) => line.includes("CARD_START")) &&
        !lines().some((line) => line.includes("CARD_END")),
      "native Ctrl+O collapses cards again",
    );
    assert.equal(requests(root), before, "card expansion does not wake the model");

    const cards = runtime.session.sessionManager
      .getBranch()
      .filter(
        (entry) =>
          entry.type === "custom_message" &&
          typeof entry.content === "string" &&
          entry.content.includes("CARD_START"),
      );
    assert.equal(cards.length, 4);
    assert.ok(
      cards.every(
        (entry) =>
          entry.type === "custom_message" &&
          typeof entry.content === "string" &&
          entry.content.endsWith("CARD_END"),
      ),
      "preview truncation never changes the saved model-visible content",
    );

    await sendCommand("/observer-cards short");
    await until(
      () => lines().some((line) => line.includes("SHORT_CARD")),
      "short native message has rendered",
    );
    const shortLines = lines();
    assert.doesNotMatch(shortLines.join("\n"), /\*\*SHORT_CARD\*\*/);
    const shortHeader = shortLines.findLast((line) => line.includes("[intercom_message]"));
    assertDefined(shortHeader);
    assert.doesNotMatch(shortHeader, /to expand|to collapse/, "short cards have no false hint");
  },
);

nodeTest(
  "native observer watches adopted legacy journals across continuation read-only and refuses foreign, outside, and symlinked paths",
  { timeout: 45000 },
  async (t) => {
    let originalFile = "";
    let original = "";
    let inode = 0;
    let commandsDir = "";
    let externalSessionId = "";
    let adoptedLaunch: Record<string, unknown> | undefined;

    const session = await createObserveTuiSession(t, {
      prefix: "observer-adoption-",
      providerName: "observe-fixture",
      observerMode: "extension",
      additionalExtensionPaths: [providerFile],
      settingsJson: {
        extensions: [providerFile],
        compaction: { enabled: false },
        retry: { enabled: false },
      },
      extraEnv: (root) => ({ OBSERVE_TEST_ROOT: root, OBSERVE_TEST_CONTEXT: "fresh" }),
      prepare: ({ root, agentDir, base, owner, manager }) => {
        for (const name of ["child", "stream-start", "stream-middle", "parent"]) {
          fs.writeFileSync(path.join(root, `release-${name}`), "release");
        }
        // Seed a completed user -> toolCall -> toolResult turn so completion turns use the fixture's post-tool reply path.
        manager.appendMessage({ role: "user", content: "seed", timestamp: 1 });
        manager.appendMessage(
          fauxAssistantMessage([{ type: "toolCall", id: "seed", name: "seed", arguments: {} }], {
            stopReason: "toolUse",
          }),
        );
        manager.appendMessage({
          role: "toolResult",
          toolCallId: "seed",
          toolName: "seed",
          content: [{ type: "text", text: "seeded" }],
          isError: false,
          timestamp: 2,
        });

        const external = sdk.SessionManager.create(root, path.join(root, "external-sessions"));
        external.appendMessage(fauxAssistantMessage("LEGACY_PUBLISHED_ACTIVITY"));
        const file = external.getSessionFile();
        assertDefined(file);
        originalFile = file;
        original = fs.readFileSync(originalFile, "utf8");
        inode = fs.statSync(originalFile).ino;
        externalSessionId = external.getSessionId();

        const adopted = {
          ...usageLaunch(originalFile),
          id: "adopted-native",
          rootId: "adopted-native",
          predecessor: "legacy-observed",
          owner,
          cwd: root,
          agentDir,
          sdk: process.env["PI_PACKAGE_DIR"] ?? "",
          entry: runtimeEntry(),
          sessionId: externalSessionId,
          provider: "observe-fixture",
          model: "native-observe",
        };
        adoptedLaunch = adopted;
        const adoptedDir = path.join(base, adopted.id);
        commandsDir = path.join(adoptedDir, "commands");
        fs.mkdirSync(commandsDir, { recursive: true });
        write(path.join(base, `legacy-${adopted.predecessor}.json`), { id: adopted.id });
        write(path.join(adoptedDir, "launch.json"), adopted);
        write(path.join(adoptedDir, "result.json"), {
          id: adopted.id,
          owner: adopted.owner,
          status: "completed",
          endedAt: Date.now(),
        });
      },
      onAfterRestore: cleanupActors,
    });

    assertDefined(adoptedLaunch);
    const { root, base, terminal, runtime, sendCommand } = session;
    const runs = runtime.session.agent.state.tools.find((tool) => tool.name === "agent_runs");
    assertDefined(runs);

    await waitForCompletionTurn(runtime.session, "adopted-native");

    const watch = async (id: string, expected: string) => {
      const before = requests(root);
      const published = fs.readFileSync(originalFile);
      const queued = fs.readdirSync(commandsDir);
      terminal.clear();
      const command = sendCommand(`/agents ${id}`);
      terminal.setSize(terminal.width === 120 ? 119 : 120);
      await until(
        () => terminal.text().includes(expected),
        `native observer processes ${id}: ${expected}`,
        () => terminal.text(),
      );
      assert.equal(requests(root), before, "observing adopted evidence never wakes a model");
      assert.deepEqual(fs.readFileSync(originalFile), published, "watching is read-only");
      assert.deepEqual(fs.readdirSync(commandsDir), queued, "watching sends no control commands");
      assert.equal(runtime.session.isStreaming, false);
      terminal.send("\x1b");
      await command;
    };

    await watch("adopted-native", "LEGACY_PUBLISHED_ACTIVITY");

    const continued = record(
      (
        await runs.execute("continue-observed", {
          action: "continue",
          id: "adopted-native",
          prompt: "Continue the adopted conversation again",
        })
      ).details,
    );
    assert.ok(typeof continued["id"] === "string");
    assert.notEqual(continued["id"], "adopted-native");
    await waitForCompletionTurn(runtime.session, continued["id"]);
    assert.equal(continued["rootId"], "adopted-native");
    assert.equal(continued["sessionFile"], originalFile);
    assert.equal(continued["sessionId"], externalSessionId);

    await watch(continued["id"], "LEGACY_PUBLISHED_ACTIVITY");
    assert.ok(fs.readFileSync(originalFile, "utf8").startsWith(original));
    assert.equal(fs.statSync(originalFile).ino, inode, "adoption/continuation retain the journal");
    for (const id of ["adopted-native", continued["id"]]) {
      assert.deepEqual(
        fs.readdirSync(path.join(base, id)).filter((file) => file.endsWith(".jsonl")),
        [],
        "neither adoption nor later continuation copies the native evidence",
      );
    }

    write(path.join(base, "foreign-owner/launch.json"), {
      ...adoptedLaunch,
      id: "foreign-owner",
      owner: "another-native-parent",
    });
    await watch("foreign-owner", "Saved child metadata is unavailable");
    fs.rmSync(path.join(base, "foreign-owner"), { recursive: true });

    write(path.join(base, "unadopted-path/launch.json"), {
      ...adoptedLaunch,
      id: "unadopted-path",
      rootId: "unadopted-path",
    });
    await watch("unadopted-path", "Child journal path is outside");

    const foreign = sdk.SessionManager.create(root, path.join(root, "foreign-sessions"));
    foreign.appendMessage(fauxAssistantMessage("FOREIGN_NATIVE_ACTIVITY"));
    const foreignFile = foreign.getSessionFile();
    assertDefined(foreignFile);
    write(path.join(base, "changed-adopted-path/launch.json"), {
      ...adoptedLaunch,
      id: "changed-adopted-path",
      sessionFile: foreignFile,
    });
    await watch("changed-adopted-path", "Child journal path is outside");

    fs.renameSync(originalFile, `${originalFile}.held`);
    fs.symlinkSync(`${originalFile}.held`, originalFile);
    await watch(continued["id"], "Child journal is not a regular file");
    assert.doesNotMatch(terminal.text(), /LEGACY_PUBLISHED_ACTIVITY|FOREIGN_NATIVE_ACTIVITY/);

    fs.unlinkSync(originalFile);
    fs.copyFileSync(foreignFile, originalFile);
    await watch(continued["id"], "Native journal identity does not match this child");
    assert.doesNotMatch(terminal.text(), /LEGACY_PUBLISHED_ACTIVITY|FOREIGN_NATIVE_ACTIVITY/);

    fs.unlinkSync(originalFile);
    fs.renameSync(`${originalFile}.held`, originalFile);
  },
);
