import { assertValid } from "../../../src/shared/schema.ts";
import { isRecord } from "../../../src/shared/unknown.ts";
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
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** Verified shell family roots recorded by the native launcher. */
export const FamilySchema = obj({ pid: int(), descendant: int() }, { open: true });
/** Seed record an earlier phase pins for later recovery. */
export const SeedSchema = obj(
  {
    runId: opt(str()),
    sessionId: opt(str()),
    sessionFile: opt(str()),
    pid: opt(int()),
    childPid: opt(int()),
    family: opt(FamilySchema),
    nativeHeader: opt(str()),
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
export const parseValidated = (schema, source) => {
  /** @type {unknown} */
  const value = typeof source === "string" ? JSON.parse(source) : source;
  assertValid(schema, value);
  return value;
};

export const SettingsExtensionsValidator = compile(obj({ extensions: arr(str()) }, { open: true }));

/**
 * @typedef {object} CompletionIdentity
 * @property {string | undefined} id
 * @property {string | undefined} receipt
 * @property {{ key?: string } | undefined} completion
 */
/**
 * @param {unknown} value
 * @returns {value is CompletionIdentity}
 */
export const isCompletionIdentity = (value) => {
  if (!isRecord(value)) {
    return false;
  }
  const completion = value["completion"];
  return (
    (value["id"] === undefined || typeof value["id"] === "string") &&
    (value["receipt"] === undefined || typeof value["receipt"] === "string") &&
    (completion === undefined || (isRecord(completion) && typeof completion["key"] === "string"))
  );
};
/** Reads and validates an actor lock's process record. */
export const readActorIdentity = (/** @type {string} */ directory) =>
  readValidated(ActorIdentitySchema, path.join(directory, "actor.lock/process.json"));
/**
 * @template T
 * @param {import("@earendil-works/pi-schema").Schema<T> | import("@earendil-works/pi-schema").Validator<T>} schema
 * @param {string} file
 * @returns {T}
 */
export const readValidated = (schema, file) =>
  parseValidated(schema, fs.readFileSync(file, "utf8"));
/**
 * Journal lines are dynamically shaped; readers validate the entries they select.
 * @param {string} text
 */
export const parseJournalLine = (text) => parseValidated(PhysicalEntrySchema, text);
/**
 * @template T
 * @param {import("@earendil-works/pi-schema").Schema<T>} schema
 * @returns {(record: unknown) => T}
 */
export const validating = (schema) => {
  const validator = compile(schema);
  return (record) => {
    assertValid(validator, record);
    return record;
  };
};

/** Actor identity recorded in an actor lock by the native launcher. */
export const ActorIdentitySchema = obj(
  {
    token: str(),
    pid: int(),
    identity: opt(str()),
  },
  { open: true },
);
/** A published shell ledger record. */
export const ShellRecordSchema = obj(
  {
    pid: int(),
    token: str(),
    identity: opt(str()),
    clock: opt(obj({ namespace: str() }, { open: true })),
  },
  { open: true },
);

/** The digest the inventory phase's codemode script returns for its parsed list result. */
export const ScriptInventorySchema = obj(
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

/** Canonical usage and continuation accounting retained in saved results and tool details. */
export const UsageResultSchema = obj(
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
export const usageDetails = (/** @type {{ details?: unknown }} */ receipt) => {
  assertValid(UsageResultDetailsValidator, receipt.details);
  return receipt.details;
};

/** Parked-authority metadata recorded at handoff. */
export const ParkedAuthoritySchema = obj(
  {
    state: str(),
    digest: str(),
    sessionId: str(),
    leafId: str(),
  },
  { open: true },
);
/** Parked run metadata recorded at handoff. */
export const ParkedRunSchema = obj({ token: str(), state: str() }, { open: true });
/** Preparation-fault evidence retained by the runtime. */
export const FaultSchema = obj({ file: str(), retained: str() }, { open: true });
/** A queued native command record. */
export const CommandRecordSchema = obj(
  {
    prompt: opt(str()),
    action: opt(str()),
    actorToken: opt(str()),
  },
  { open: true },
);
/** A published nested tool result. */
export const NestedResultSchema = obj({ isError: bool() }, { open: true });
/** Session journal entries in retained fault evidence. */
export const JournalEntrySchema = obj(
  {
    type: opt(str()),
    parentSession: opt(str()),
    cacheSessionId: opt(str()),
    message: opt(obj({ role: opt(str()) }, { open: true })),
  },
  { open: true },
);

/** Completion notice entries published in a native session journal. */
export const CompletionNoticeSchema = obj(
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
export const AdmissionSchema = obj(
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
export const ExitSchema = obj({ code: opt(int()) }, { open: true });
/** A run's recorded result summary. */
export const ResultSchema = obj(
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
export const SpawnErrorSchema = obj({ error: str() }, { open: true });
/** A run's recorded successor run id. */
export const SuccessorSchema = obj({ id: str() }, { open: true });
/** A run's readiness record. */
export const ReadySchema = obj({ token: str(), pid: opt(int()) }, { open: true });
/** An actor lock's claim record. */
export const ClaimSchema = obj({ token: str() }, { open: true });
/** Agent settings written by the fixture and runtime. */
export const SettingsSchema = obj(
  {
    extensions: arr(str()),
    defaultProjectTrust: opt(str()),
  },
  { open: true },
);
/** Session journal header line: type, working directory, session id. */
export const SessionHeaderSchema = obj(
  {
    type: opt(str()),
    cwd: opt(str()),
    id: opt(str()),
  },
  { open: true },
);
/** Physical session journal entries written by the runtime. */
export const PhysicalEntrySchema = obj(
  {
    type: opt(str()),
    id: opt(str()),
    customType: opt(str()),
    details: opt(unknown()),
    message: opt(obj({ role: opt(str()) }, { open: true })),
  },
  { open: true },
);
export const StatusSchema = obj({ status: str() }, { open: true });
export const ExitOutcomeSchema = obj(
  {
    code: nullable(int()),
    signal: nullable(str()),
  },
  { open: true },
);
export const NumericExitOutcomeSchema = obj(
  {
    code: nullable(num()),
    signal: nullable(str()),
  },
  { open: true },
);
export const ResultEnvelopeSchema = obj({ result: unknown() }, { open: true });
export const publishedFiles = (/** @type {string} */ directory) =>
  fs.readdirSync(directory).filter((name) => name.endsWith(".json"));

/** @param {string | undefined} runId */
export const currentRunId = (runId) => {
  assert.ok(runId !== undefined, "expected an active run id");
  return runId;
};

/** @param {typeof import("../../../src/agent/contracts.ts").telemetrySchema} TelemetrySchema */
export function createRunDetails(TelemetrySchema) {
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

  const runsDetails = (/** @type {{ details?: unknown }} */ receipt) => {
    assertValid(RunsInventoryValidator, receipt.details);
    return receipt.details;
  };
  return { runDetails, runsDetails };
}
