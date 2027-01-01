import { validating } from "./records.mjs";
import { arr, int, nullable, obj, opt, str, unknown } from "@earendil-works/pi-schema";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** @param {string} root */
export function createTelemetry(root) {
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
      receiptLookups: arr(str()),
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
  return {
    requests,
    publishedRecords,
    requestFor,
    firstRequest,
    lastRequest,
    nativeStarts,
    actorTicks,
    commandPolls,
    shellPolls,
    journalReads,
  };
}
