import * as fs from "node:fs";
import * as path from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { Launch } from "./contracts.ts";
import type { loadSDK } from "./host.ts";
import { read, write } from "./storage.ts";

type Request = {
  sessionManager: ExtensionContext["sessionManager"];
  path?: string;
  result?: { cwd?: string; error?: string };
};

const cwdInitializedSchema = obj({ cwd: str({ minLength: 1 }) }, { open: true });
const CONTINUE_CWD_HINT =
  'Pass an existing directory via cwd on agent_runs({ action: "continue", id, prompt, cwd }) to resume a settled run.';

export function resolveCwd(baseCwd: string, requestedCwd?: string): string {
  return path.resolve(baseCwd, requestedCwd ?? ".");
}

export function repeatsCwdReset(launch: Launch, cwd: string): boolean {
  return launch.explicitCwd === true && sameDirectory(cwd, launch.cwd);
}

export function sameDirectory(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  if (resolvedA === resolvedB) {
    return true;
  }
  try {
    return fs.realpathSync(resolvedA) === fs.realpathSync(resolvedB);
  } catch {
    return false;
  }
}

function editDistance(target: string, name: string): number {
  // One row of Levenshtein distances, updated left to right.
  const row = Array.from({ length: target.length + 1 }, (_, i) => i);
  let left = target.length;
  for (let i = 0; i < name.length; i++) {
    let diagonal = i;
    for (const [j, above] of row.entries()) {
      left =
        j === 0
          ? i + 1
          : Math.min(above + 1, left + 1, diagonal + Number(name[i] !== target[j - 1]));
      row[j] = left;
      diagonal = above;
    }
  }
  return left;
}

function missingCwdHint(cwd: string): string {
  let missing = cwd;
  let nearest = "";
  try {
    while (path.dirname(missing) !== missing) {
      const parent = path.dirname(missing);
      if (fs.statSync(parent, { throwIfNoEntry: false })?.isDirectory() === true) {
        nearest = ` Nearest directory: ${parent}.`;
        const target = path.basename(missing).toLowerCase();
        const names = fs
          .readdirSync(parent, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map(({ name }) => ({ name, distance: editDistance(target, name.toLowerCase()) }))
          .sort((a, b) =>
            a.distance === b.distance ? a.name.localeCompare(b.name) : a.distance - b.distance,
          )
          .slice(0, 6)
          .map(({ name }) => name);
        return names.length > 0 ? `${nearest} Nearby directories: ${names.join(", ")}.` : nearest;
      }
      missing = parent;
    }
  } catch {
    // An unreadable directory must not mask the original ENOENT.
  }
  return nearest;
}

function unavailableCwdError(error: unknown, cwd: string, label: string, hint: string): Error {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const detail = error instanceof Error ? error.message : String(error);
  const problem =
    code === "ENOENT"
      ? `${label} working directory does not exist: ${cwd}.${missingCwdHint(cwd)}`
      : `${label} working directory is unavailable (${cwd}): ${detail}.`;
  return Object.assign(
    new Error(`${problem}${hint}`, { cause: error }),
    typeof code === "string" ? { code } : {},
  );
}

export function assertSpawnCwd(
  cwd: string,
  label = "Child",
  options?: { readonly continueHint?: boolean | undefined },
): void {
  const hint = options?.continueHint === false ? "" : ` ${CONTINUE_CWD_HINT}`;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch (error) {
    throw unavailableCwdError(error, cwd, label, hint);
  }
  if (!stat.isDirectory()) {
    throw Object.assign(
      new Error(`${label} working directory is not a directory: ${cwd}.${hint}`),
      { code: "ENOTDIR" },
    );
  }
}

export function resolveDelegatedCwd(
  baseCwd: string,
  requestedCwd?: string,
  label = "Delegation",
): string {
  const cwd = resolveCwd(baseCwd, requestedCwd);
  assertSpawnCwd(cwd, label, { continueHint: false });
  return cwd;
}

export function localCwdOwner(source: { source: string; path: string }): boolean {
  return /(?:^|[/\\:@])(?:pi-)?change-working-dir(?:[/\\@:.>]|$)/.test(
    `${source.source}/${source.path}`,
  );
}

/** Built-in session cwd extension when the selected Pi host exports it. */
export function changeWorkingDirExtension(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
): ExtensionFactory | undefined {
  return typeof sdk.createChangeWorkingDirExtension === "function"
    ? sdk.createChangeWorkingDirExtension()
    : undefined;
}
function hasOwner(pi: ExtensionAPI): boolean {
  return (
    pi.getAllTools().some((tool) => tool.name === "change_dir" || localCwdOwner(tool.sourceInfo)) ||
    pi
      .getCommands()
      .some(
        (command) =>
          command.source === "extension" &&
          (/^cwd(?::\d+)?$/.test(command.name) || localCwdOwner(command.sourceInfo)),
      )
  );
}
function reply(request: Request): string | undefined {
  if (request.result?.error !== undefined && request.result.error !== "") {
    throw new Error(request.result.error);
  }
  if (request.result && (request.result.cwd === undefined || request.result.cwd === "")) {
    throw new Error("Directory owner returned no execution directory.");
  }
  return request.result?.cwd;
}
export function executionCwd(pi: ExtensionAPI, ctx: ExtensionContext): string {
  const request: Request = { sessionManager: ctx.sessionManager };
  pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
  const cwd = reply(request);
  if (cwd === undefined && hasOwner(pi)) {
    throw new Error("Loaded directory owner did not resolve cwd; update pi-change-working-dir.");
  }
  return cwd ?? ctx.cwd;
}
export function initializeCwd(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  cwd: string,
  directory: string,
): void {
  // A saved continuation restores its owner's latest selection, not its frozen launch directory.
  const current = executionCwd(pi, ctx);
  const marker = path.join(directory, "cwd-initialized.json");
  const existing = read(marker, cwdInitializedSchema);
  if (existing !== undefined && sameDirectory(existing.cwd, cwd)) {
    return;
  }
  selectCwd(pi, ctx, cwd, current);
  write(marker, { cwd });
}

/** An explicit continuation can reset a branch selection even in the original project. */
export function selectCwd(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  cwd: string,
  current?: string,
): void {
  if (hasOwner(pi) || !sameDirectory(current ?? executionCwd(pi, ctx), ctx.cwd)) {
    const request: Request = { sessionManager: ctx.sessionManager, path: cwd };
    pi.events.emit("pi-change-working-dir:set-execution-cwd", request);
    const selected = reply(request);
    if (selected === undefined || fs.realpathSync(selected) !== fs.realpathSync(cwd)) {
      throw new Error("Directory owner did not initialize the requested child cwd.");
    }
  } else if (fs.realpathSync(ctx.cwd) !== fs.realpathSync(cwd)) {
    throw new Error("Native child directory does not match launch cwd.");
  }
}
