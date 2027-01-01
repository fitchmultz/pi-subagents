import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { contentText } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { successorSchema } from "../../src/agent/contracts.ts";
import { branchReports } from "../../src/agent/reports.ts";
import { read, runDirectories, savedLaunch } from "../../src/agent/storage.ts";
import { readCanonicalResult } from "../../src/agent/usage.ts";
import { until, waitForCompletionTurn } from "../support/agent-observe-integration.ts";
import { createObserveTuiSession } from "../support/agent-observe-tui.ts";
import { assertDefined } from "../support/assertions.ts";

nodeTest(
  "native continuation keeps the original failed attempt separate in Issues and All",
  async (t) => {
    const provider = path.resolve("test/fixtures/agent-observe-continuation.ts");
    const { base, owner, runtime, terminal, shown, sendCommand } = await createObserveTuiSession(
      t,
      {
        prefix: "observe-continuation-",
        providerName: "observe-continuation",
        observerMode: "extension",
        perSessionServices: true,
        additionalExtensionPaths: [provider],
        settingsJson: {
          extensions: [provider],
          compaction: { enabled: false },
          retry: { enabled: false },
        },
      },
    );

    await runtime.session.prompt("launch");
    const launches = runDirectories(base).map((id) => savedLaunch(base, id, owner));
    const first = launches.find((launch) => launch.name === "retry-child");
    assertDefined(first);
    const firstId = first.id;
    await until(
      () =>
        launches.length === 2 &&
        launches.every((launch) => readCanonicalResult(base, launch)?.status === "failed"),
      "both native failures were saved",
    );
    await runtime.session.waitForIdle();

    const issues = sendCommand("/agents");
    await until(
      () => shown().includes("◉ All 2") && shown().includes("Issues 2"),
      "no live work opens on All, even when the session has recorded failures",
      shown,
    );
    terminal.send("2");
    await until(
      () => shown().includes("◉ Issues 2") && shown().includes("unrelated-child"),
      "both recorded failures are visible in Issues",
      shown,
    );
    terminal.send("\x1b");
    await issues;

    await until(
      () => branchReports(runtime.session.sessionManager).size === 2,
      "both completion reports reached the parent",
    );
    await runtime.session.waitForIdle();
    await runtime.session.prompt(`retry ${firstId}`, { streamingBehavior: "followUp" });
    const linkFile = path.join(base, firstId, "successor.json");
    await until(
      () => read(linkFile, successorSchema) !== undefined,
      "the parent published the continuation",
    );
    const link = read(linkFile, successorSchema);
    assertDefined(link);
    const retry = savedLaunch(base, link.id, owner);
    assert.equal(retry.sessionFile, first.sessionFile);
    assert.equal(retry.sessionId, first.sessionId);
    await until(
      () => readCanonicalResult(base, retry) !== undefined,
      "native retry published a terminal result",
    );
    const retryResult = readCanonicalResult(base, retry);
    assertDefined(retryResult);
    assert.equal(retryResult.status, "completed", retryResult.error);
    await waitForCompletionTurn(runtime.session, retry.id);
    const manager = SessionManager.open(first.sessionFile);
    const firstEntry = readCanonicalResult(base, first)?.terminalEntryId;
    const retryEntry = retryResult.terminalEntryId;
    assertDefined(firstEntry);
    assert.equal(retry.predecessorJournalPrefix, undefined, "an exact receipt needs no watermark");
    assertDefined(retryEntry);
    const branch = manager.getBranch(retryEntry);
    assert.ok(branch.some((entry) => entry.id === firstEntry));
    assert.deepEqual(
      branch.flatMap((entry) =>
        entry.type === "message" && entry.message.role === "user"
          ? [contentText(entry.message.content, "")]
          : [],
      ),
      ["FIRST_ASSIGNMENT", "RETRY_ASSIGNMENT"],
      "the continued branch saves each assignment once without model-only attribution",
    );
    const journal = fs.readFileSync(first.sessionFile);

    const history = sendCommand(`/agents ${firstId}`);
    await until(
      () =>
        shown().includes("FIRST_ATTEMPT_REPORT") &&
        shown().includes("Failed · end of transcript") &&
        !shown().includes("Loading published content"),
      "the original attempt remains readable",
      shown,
    );
    assert.doesNotMatch(shown(), /RETRY_ASSIGNMENT|RETRY_SUCCEEDED/u);
    assert.match(shown(), /Issues 1.*All 3/u);
    assert.match(shown(), /Completed on retry/u);
    terminal.send("\x1b");
    await history;

    const continued = sendCommand(`/agents ${retry.id}`);
    await until(
      () => shown().includes("RETRY_SUCCEEDED") && shown().includes("FIRST_ATTEMPT_REPORT"),
      "All can read the retry and its inherited context",
      shown,
    );
    assert.match(shown(), /includes earlier context/u);
    assert.match(shown(), /Completed · end of transcript/u);
    terminal.send("2");
    terminal.send("a");
    await until(
      () => shown().includes("◉ Issues 1") && shown().includes("UNRELATED_FAILURE_REPORT"),
      "the issue shortcut still reaches the unrelated failure",
      shown,
    );
    assert.deepEqual(
      fs.readFileSync(first.sessionFile),
      journal,
      "observation leaves the journal unchanged",
    );
    terminal.send("\x1b");
    await continued;
  },
);
