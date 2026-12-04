import * as fs from "node:fs";
import * as path from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { read, write } from "./storage.ts";

type Request = {
  sessionManager: ExtensionContext["sessionManager"];
  path?: string;
  result?: { cwd?: string; error?: string };
};

const cwdInitializedSchema = obj({ cwd: str({ minLength: 1 }) }, { open: true });

export function resolveCwd(baseCwd: string, requestedCwd?: string): string {
  return path.resolve(baseCwd, requestedCwd ?? ".");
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

export function resolveDelegatedCwd(
  baseCwd: string,
  requestedCwd?: string,
  label = "Delegation",
): string {
  const cwd = resolveCwd(baseCwd, requestedCwd);
  const stat = fs.statSync(cwd, { throwIfNoEntry: false });
  if (stat === undefined) {
    throw new Error(`${label} cwd does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`${label} cwd is not a directory: ${cwd}`);
  }
  return cwd;
}

export function assertSpawnCwd(cwd: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(cwd);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    const detail = error instanceof Error ? error.message : String(error);
    throw Object.assign(
      new Error(
        `Child working directory is unavailable (${cwd}): ${detail}. Pass an existing directory via cwd on agent_runs({ action: "continue", id, prompt, cwd }) if resuming a settled run.`,
        { cause: error },
      ),
      typeof code === "string" ? { code } : {},
    );
  }
  if (!stat.isDirectory()) {
    throw Object.assign(new Error(`Child working directory is not a directory: ${cwd}.`), {
      code: "ENOTDIR",
    });
  }
}

export function localCwdOwner(source: { source: string; path: string }): boolean {
  return /(?:^|[/\\:@])(?:pi-)?change-working-dir(?:[/\\@:.>]|$)/.test(
    `${source.source}/${source.path}`,
  );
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
  if (hasOwner(pi) || fs.realpathSync(current) !== fs.realpathSync(ctx.cwd)) {
    const request: Request = { sessionManager: ctx.sessionManager, path: cwd };
    pi.events.emit("pi-change-working-dir:set-execution-cwd", request);
    const selected = reply(request);
    if (selected === undefined || fs.realpathSync(selected) !== fs.realpathSync(cwd)) {
      throw new Error("Directory owner did not initialize the requested child cwd.");
    }
  } else if (fs.realpathSync(ctx.cwd) !== fs.realpathSync(cwd)) {
    throw new Error("Native child directory does not match launch cwd.");
  }
  write(marker, { cwd });
}
