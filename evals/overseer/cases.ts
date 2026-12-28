import { hash } from "node:crypto";
import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import {
  arr,
  bool,
  int,
  lit,
  map,
  num,
  obj,
  oneOf,
  opt,
  str,
  unknown,
  union,
  type Static,
} from "@earendil-works/pi-schema";
import { assertValid } from "../../src/shared/schema.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { skepticFindingKindSchema } from "../../src/agent/contracts.ts";
import { parentFindingKindSchema } from "../../src/agent/overseer-parent-skeptic.ts";

export const home = path.join(homedir(), ".pi", "overseer-replay");
export const kinds = ["parent-shell", "parent-coordination", "child-mid", "child-final"] as const;
export type Kind = (typeof kinds)[number];
const text = str({ minLength: 1 });
const natural = int({ minimum: 0 });
const positive = int({ minimum: 1 });
const strings = arr(str());
const prior = obj({
  file: text,
  kind: skepticFindingKindSchema,
  excerpt: text,
  why: text,
  status: oneOf(["observed", "noted", "approved", "steered"]),
  checkpoint: natural,
  tree: opt(text),
  hunkDigest: opt(text),
});
const child = obj({
  taskPrompt: text,
  ownerContext: opt(str()),
  owner: opt(text),
  baselineLeaf: opt(text),
  corrections: opt(arr(obj({ id: text, prompt: text, checkpoint: natural }))),
  description: opt(text),
  tree: opt(text),
  history: opt(strings),
  priorFindings: opt(arr(prior)),
  sharedScope: opt(union([lit("unscoped"), obj({ confirmed: strings, inferred: strings })])),
  diff: opt(str()),
  focus: opt(str()),
  supplementalContext: opt(text),
  siblingAssignments: opt(strings),
  changedFiles: opt(arr(text, { minItems: 1 })),
});
const sibling = obj({ id: text, name: text, input: map(unknown()) });
const parent = obj({
  toolCallId: text,
  cwd: opt(text),
  siblings: opt(arr(sibling)),
  submitted: opt(obj({ name: text, input: map(unknown()) })),
  runs: opt(
    arr(
      obj({
        id: text,
        cwd: text,
        name: opt(str()),
        status: text,
        createdAt: num(),
        endedAt: opt(num()),
      }),
    ),
  ),
  watchers: opt(
    arr(
      obj({
        id: str({ pattern: "^[a-f0-9-]{36}$" }),
        logFile: text,
        verdict: text,
        observedAt: num(),
        command: text,
        cwd: opt(str()),
        createdAt: opt(text),
      }),
    ),
  ),
});
const extra = obj({
  fileStats: opt(arr(obj({ path: text, bytes: natural, lines: natural }))),
  enclosingContext: opt(strings),
  siblingAssignments: opt(strings),
  checkResults: opt(strings),
});
const fields = {
  id: str({ pattern: "^[A-Za-z0-9][A-Za-z0-9_.-]*$" }),
  kind: oneOf(kinds),
  summary: text,
  label: oneOf(["should_flag", "should_allow"]),
  provenance: text,
  expected: opt(
    obj({ category: union([skepticFindingKindSchema, parentFindingKindSchema]), reason: text }),
  ),
  pairId: opt(text),
  splitGroup: opt(text),
  sensitivity: opt(bool()),
  judge: opt(text),
  standingRules: opt(strings),
  extraContext: opt(extra),
  child: opt(child),
  parent: opt(parent),
};
export const specSchema = obj(fields);
export type Spec = Static<typeof specSchema>;
export const sourceSchema = obj({
  sessionId: text,
  sessionVersion: positive,
  line: positive,
  leaf: text,
  prefixBytes: positive,
  sha256: str({ pattern: "^[a-f0-9]{64}$" }),
  timestamp: text,
  prefix: text,
});
export type Source = Static<typeof sourceSchema>;
const frozenSchema = obj({
  ...fields,
  version: lit(1),
  source: sourceSchema,
  ownerSource: opt(sourceSchema),
});
export type Frozen = Static<typeof frozenSchema>;

export function parseCase(input: unknown): Frozen {
  assertValid(frozenSchema, input);
  const isParent = input.kind.startsWith("parent-");
  if (isParent !== (input.parent !== undefined) || isParent === (input.child !== undefined)) {
    throw new Error("Review kind and input do not match");
  }
  if ((input.label === "should_flag") !== (input.expected !== undefined)) {
    throw new Error("Only should_flag cases require expected.category and expected.reason");
  }
  if (input.expected) {
    if (isParent) {
      assertValid(parentFindingKindSchema, input.expected.category);
    } else {
      assertValid(skepticFindingKindSchema, input.expected.category);
    }
  }
  if (input.child && (input.child.diff === undefined || !input.child.changedFiles)) {
    throw new Error("Child requires frozen diff and changedFiles");
  }
  return input;
}

export function json(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new SyntaxError(`${file}: ${error.message}`, { cause: error });
    }
    throw error;
  }
}

export function digest(data: string | Buffer): string {
  return hash("sha256", data, "hex");
}

function inRepo(directory: string): boolean {
  let current = directory;
  while (true) {
    if (fs.existsSync(path.join(current, ".git"))) {
      return true;
    }
    const ancestor = path.dirname(current);
    if (ancestor === current) {
      return false;
    }
    current = ancestor;
  }
}

export function privateDir(directory: string, allowRepo = false): string {
  const absolute = path.resolve(directory);
  let nearest = absolute;
  while (!fs.existsSync(nearest)) {
    const ancestor = path.dirname(nearest);
    if (ancestor === nearest) {
      throw new Error("No accessible ancestor for replay output");
    }
    nearest = ancestor;
  }
  if (!allowRepo && inRepo(fs.realpathSync(nearest))) {
    throw new Error("Private replay output must be outside a Git checkout");
  }
  fs.mkdirSync(absolute, { recursive: true, mode: 0o700 });
  const real = fs.realpathSync(absolute);
  if (process.platform !== "win32" && (fs.statSync(real).mode & 0o077) !== 0) {
    throw new Error("Use a private output directory (chmod 700)");
  }
  return real;
}

export function save(directory: string, name: string, content: string): void {
  fs.writeFileSync(path.join(directory, name), content, { flag: "wx", mode: 0o600 });
}

function savePrefix(directory: string, source: Source) {
  const { prefix, ...anchor } = source;
  const name = anchor.sha256 + ".jsonl";
  const file = path.join(directory, name);
  if (!fs.existsSync(file)) {
    save(directory, name, prefix);
  } else if (digest(fs.readFileSync(file)) !== anchor.sha256) {
    throw new Error("Corrupt journal sidecar");
  }
  return anchor;
}

export function saveCase(directory: string, item: Frozen): void {
  const { source, ownerSource, ...spec } = item;
  const record = {
    ...spec,
    source: savePrefix(directory, source),
    ...(ownerSource === undefined ? {} : { ownerSource: savePrefix(directory, ownerSource) }),
  };
  save(directory, item.id + ".json", JSON.stringify(record, null, 2) + "\n");
}

function hydrate(directory: string, source: unknown) {
  if (!isRecord(source) || source.prefix !== undefined) {
    return source;
  }
  const { sha256, prefixBytes } = source;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new Error("Missing prefix digest");
  }
  const file = path.join(directory, sha256 + ".jsonl");
  if (fs.statSync(file).size !== prefixBytes) {
    throw new Error("Frozen journal size mismatch");
  }
  const data = fs.readFileSync(file);
  if (digest(data) !== sha256) {
    throw new Error("Frozen journal digest mismatch");
  }
  return { ...source, prefix: data.toString("utf8") };
}

export function loadCase(file: string): Frozen {
  const raw = json(file);
  if (!isRecord(raw)) {
    throw new Error("Expected frozen case object");
  }
  const dir = path.dirname(file);
  const source = hydrate(dir, raw.source);
  const ownerSource = hydrate(dir, raw.ownerSource);
  return parseCase({ ...raw, source, ...(ownerSource === undefined ? {} : { ownerSource }) });
}
