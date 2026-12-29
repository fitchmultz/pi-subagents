import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionStartEvent,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "../pi-intercom/agent-dir.ts";
import { eventAgentDir, isToolHostEvent } from "../shared/tool-host.ts";
import { getDeferredBranch } from "../shared/session-entries.ts";
import {
  errorMessage,
  isRecord,
  isUnknownArray,
  recordAt,
  type UnknownRecord,
} from "../shared/unknown.ts";
import {
  overseerGlobalStateSchema,
  overseerLiveStateSchema,
  THINKING_LEVELS,
  type Launch,
  type OverseerGlobalState,
  type OverseerLaunch,
} from "./contracts.ts";
import { notifyInventory } from "./inventory-events.ts";
import {
  shadowSettings,
  validReviewerList,
  validSpec,
  type ShadowSettings,
} from "./overseer-shadow.ts";
import { turnEvents } from "./host.ts";
import {
  BranchCache,
  clearLiveOverseerContext,
  writeLiveOverseerContext,
  STEERED_QUESTION_REPLY,
  captureOwnerBranchContext,
  captureOwnerContext,
  type OwnerBranchContext,
  MAX_RULE_CHARS,
  normalizeStandingRuleSections,
} from "./overseer-owner-context.ts";
import { fitStandingRuleSections } from "./overseer-parent-prompt-budget.ts";
import type { ParentRun } from "./overseer-parent-evidence.ts";
import { registerParentEdits } from "./overseer-edit-hooks.ts";
import { ownerDirectory, read, write } from "./storage.ts";
import type { DelegateInput } from "./tool-schemas.ts";

export const OVERSEER_ENTRY_TYPE = "subagents-overseer";
export const OVERSEER_GLOBAL_STATE_FILE = "subagents-overseer.json";
export const OVERSEER_STATE_FILE = "overseer.json";
export { writeLiveOverseerContext, readLiveOverseerContext } from "./overseer-owner-context.ts";
export const DEFAULT_OVERSEER_MODEL = "inherit";
export const DEFAULT_OVERSEER_JUDGE = "auto";

export { resolveAgentDir };

function readGlobalOverseerState(agentDir: string): OverseerGlobalState | undefined {
  try {
    const file = path.join(agentDir, OVERSEER_GLOBAL_STATE_FILE);
    return read(file, overseerGlobalStateSchema);
  } catch {
    return undefined;
  }
}

export function readGlobalOverseerEnabled(agentDir: string): boolean | undefined {
  return readGlobalOverseerState(agentDir)?.enabled;
}

function globalHistory(state: OverseerGlobalState) {
  return state.history ?? [{ at: state.updatedAt, enabled: state.enabled ?? null }];
}

function globalEnabledAt(state: OverseerGlobalState, createdAt: number): boolean | undefined {
  let latest = -Infinity;
  let enabled: boolean | undefined;
  for (const entry of globalHistory(state)) {
    // For changes in the same millisecond, the last write wins.
    if (entry.at <= createdAt && entry.at >= latest) {
      latest = entry.at;
      enabled = entry.enabled ?? undefined;
    }
  }
  return enabled;
}

export function readGlobalOverseerEnabledAt(
  agentDir: string,
  createdAt: number,
): boolean | undefined {
  const state = readGlobalOverseerState(agentDir);
  return state === undefined ? undefined : globalEnabledAt(state, createdAt);
}

export function writeGlobalOverseerEnabled(agentDir: string, enabled: boolean | undefined): void {
  const file = path.join(agentDir, OVERSEER_GLOBAL_STATE_FILE);
  const prev = readGlobalOverseerState(agentDir);
  if (enabled === undefined && prev === undefined && !fs.existsSync(file)) {
    return;
  }
  const now = Date.now();
  const history = prev === undefined ? [] : globalHistory(prev);
  history.push({ at: now, enabled: enabled ?? null });
  write(file, {
    version: 1 as const,
    ...(enabled === undefined ? {} : { enabled }),
    updatedAt: now,
    history,
  });
}

export function overseerUsageRecorder(
  pi: Pick<ExtensionAPI, "appendUsage">,
): (record: UsageRecord) => void {
  return (record) => {
    pi.appendUsage(record);
  };
}

/** Live parent overseer state, shared with running children via `<base>/overseer.json`. */
export interface ActiveOverseer extends ShadowSettings {
  readonly enabled: boolean;
  readonly judge: string;
  readonly structuralCheckpoints: boolean;
}

export function writeLiveOverseer(
  base: string,
  state: Omit<OverseerState, "model"> & {
    readonly baselineGlobalEnabled?: boolean | null | undefined;
  },
): void {
  if (!fs.existsSync(base)) {
    return;
  }
  write(path.join(base, OVERSEER_STATE_FILE), {
    version: 1 as const,
    enabled: state.enabled,
    ...(state.baselineGlobalEnabled === undefined
      ? {}
      : { baselineGlobalEnabled: state.baselineGlobalEnabled }),
    judge: state.judge,
    reviewer: state.judge,
    ...shadowSettings(state),
    structuralCheckpoints: state.structuralCheckpoints === true,
    updatedAt: Date.now(),
  });
  notifyInventory(base);
}

export function activeOverseer(base: string, launch: Pick<Launch, "overseer">): ActiveOverseer {
  const live = read(path.join(base, OVERSEER_STATE_FILE), overseerLiveStateSchema);
  const source = live ?? launch.overseer;
  return {
    enabled: source?.enabled === true,
    judge: source?.reviewer ?? source?.judge ?? DEFAULT_OVERSEER_JUDGE,
    ...shadowSettings(source),
    structuralCheckpoints:
      (live?.structuralCheckpoints ?? launch.overseer?.structuralCheckpoints) === true,
  };
}

const PROMPT_SECTION = [
  "Overseer: discuss architecture and check language/package primitives before delegating. Edit directly only for small scripts or surgical fixes.",
  "Spawn independent assignments as parallel children in one batch. Continue the same child for follow-ups. Prefer isolated worktrees for edits.",
  "Reuse existing proof. If an important changed user flow still lacks evidence of the outcome, delegate a fresh child (readOnly: true) to try it end to end. Give the request, corrections, exact target/build, starting state and authorized limits, not the builder's account or a prescribed path. Ask what happened and what remains unverified. Missing proof isn't failure.",
  "Review can block irreversible commands that conflict with owner instructions or standing rules. Delegation, steering and Intercom reviews are asynchronous.",
  'Children pause for review findings, repeated tool errors or configured structural checkpoints. Use agent_runs({ action: "continue", id, checkpointId }) with the active ID: omit prompt to approve, add prompt to steer and require re-review. Stop with action: "stop".',
].join("\n");

export interface OverseerState extends ShadowSettings {
  readonly enabled: boolean;
  readonly model: string;
  readonly judge: string;
  readonly structuralCheckpoints?: boolean | undefined;
}

export interface PreparedOverseerDelegation {
  readonly defaultModel?: string;
  readonly defaultThinking?: ThinkingLevel;
  readonly overseer?: OverseerLaunch;
}

const strOr = (v: unknown, fb: string): string =>
  typeof v === "string" && v.trim().length > 0 ? v.trim() : fb;

function reviewerList(value: unknown): string {
  const spec = isUnknownArray(value)
    ? value.map((item) => (typeof item === "string" ? item : "invalid reviewer entry")).join(",")
    : strOr(value, DEFAULT_OVERSEER_JUDGE);
  return spec
    .split(",")
    .map((part) => {
      const token = part.trim();
      const lower = token.toLowerCase();
      return lower === "auto" || lower === "off" ? lower : token;
    })
    .join(",");
}

const normModel = (v: unknown, fb: string): string => {
  const s = strOr(v, fb);
  return s.toLowerCase() === "inherit" ? "inherit" : s;
};

const isThinking = (v: string): v is ThinkingLevel =>
  (THINKING_LEVELS as readonly string[]).includes(v);

export function splitModelSpec(model: string): {
  readonly defaultModel?: string;
  readonly defaultThinking?: ThinkingLevel;
} {
  if (model.toLowerCase() === "inherit") {
    return {};
  }
  const slash = model.indexOf("/");
  const colon = model.lastIndexOf(":");
  if (slash > 0 && colon > slash + 1) {
    const suffix = model.slice(colon + 1);
    if (isThinking(suffix)) {
      return { defaultModel: model.slice(0, colon), defaultThinking: suffix };
    }
  }
  return { defaultModel: model };
}

export { captureOwnerContext };
export { captureOwnerBranchContext, type OwnerBranchContext } from "./overseer-owner-context.ts";

function hostSettings(pi: Pick<ExtensionAPI, "getSettings">): UnknownRecord | undefined {
  try {
    const res: unknown = pi.getSettings();
    return isRecord(res) ? res : undefined;
  } catch {
    return undefined;
  }
}

const overseerConfig = (settings: UnknownRecord | undefined) =>
  recordAt(recordAt(settings, "subagents"), "overseer");

export function overseerFromSettings(
  settings: UnknownRecord | undefined,
  flagEnabled = false,
  globalEnabled?: boolean,
): OverseerState {
  const cfg: UnknownRecord = overseerConfig(settings) ?? {};
  const judge = reviewerList(cfg.reviewer ?? cfg.judge);
  return {
    enabled: flagEnabled || (globalEnabled ?? cfg.enabled === true),
    model: normModel(cfg.model ?? cfg.worker, DEFAULT_OVERSEER_MODEL),
    judge: strOr(judge, DEFAULT_OVERSEER_JUDGE),
    ...shadowSettings(cfg),
    structuralCheckpoints: cfg.structuralCheckpoints === true,
  };
}

export function prepareOverseerFromState(state: OverseerState): PreparedOverseerDelegation {
  if (!state.enabled) {
    return {};
  }
  return {
    ...splitModelSpec(state.model),
    overseer: {
      enabled: true,
      judge: state.judge,
      ...shadowSettings(state),
      ...(state.structuralCheckpoints === true ? { structuralCheckpoints: true } : {}),
    },
  };
}

// Session replacement can recreate both the extension and the session manager.
const BASELINE_KEY = Symbol.for("pi-subagents.overseer-session-baseline");
type SessionBaselines = Map<string, boolean | undefined>;
const host: typeof globalThis & { [BASELINE_KEY]?: SessionBaselines } = globalThis;
if (!(host[BASELINE_KEY] instanceof Map)) {
  host[BASELINE_KEY] = new Map();
}
const sessionBaselines = host[BASELINE_KEY];

function startupGlobalEnabled(agentDir: string, createdAt: number): boolean | undefined {
  // A cold --resume or --continue also reports "startup".
  const state = readGlobalOverseerState(agentDir);
  return state !== undefined && Number.isFinite(createdAt) && createdAt < state.updatedAt
    ? globalEnabledAt(state, createdAt)
    : state?.enabled;
}

function savedOwnerBaseline(
  agentDir: string,
  sessionId: string,
): { readonly found: true; readonly enabled: boolean | undefined } | undefined {
  try {
    const file = path.join(ownerDirectory(agentDir, sessionId), OVERSEER_STATE_FILE);
    const live = read(file, overseerLiveStateSchema);
    // Live enabled follows the branch. A null baseline means there was no global override.
    return live?.baselineGlobalEnabled === undefined
      ? undefined
      : { found: true, enabled: live.baselineGlobalEnabled ?? undefined };
  } catch {
    return undefined;
  }
}

function isRestoredWorkingSession(event: {
  readonly type: "session_start";
  readonly restoredFromWorkingSession?: boolean;
}): boolean {
  return event.restoredFromWorkingSession === true;
}

function initialGlobalEnabled(
  ctx: ExtensionContext,
  sessionId: string,
  event: SessionStartEvent,
): boolean | undefined {
  const agentDir = resolveAgentDir(ctx, event);
  const restored = isRestoredWorkingSession(event);
  if (!restored && ["new", "fork"].includes(event.reason)) {
    return readGlobalOverseerEnabled(agentDir);
  }
  const saved = savedOwnerBaseline(agentDir, sessionId);
  if (saved !== undefined) {
    return saved.enabled;
  }
  const createdAt = Date.parse(ctx.sessionManager.getHeader()?.timestamp ?? "");
  if (!restored && event.reason === "startup") {
    return startupGlobalEnabled(agentDir, createdAt);
  }
  return Number.isFinite(createdAt)
    ? readGlobalOverseerEnabledAt(agentDir, createdAt)
    : readGlobalOverseerEnabled(agentDir);
}

function sessionDefaults(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: SessionStartEvent | "tree",
): { state: OverseerState; baselineGlobalEnabled: boolean | null } {
  const sessionId = ctx.sessionManager.getSessionId();
  const settings = hostSettings(pi);
  const flagEnabled = pi.getFlag("overseer") === true;
  let globalEnabled = sessionBaselines.get(sessionId);
  if (!sessionBaselines.has(sessionId) && event !== "tree") {
    globalEnabled = initialGlobalEnabled(ctx, sessionId, event);
    sessionBaselines.set(sessionId, globalEnabled);
  }
  return {
    state: overseerFromSettings(settings, flagEnabled, globalEnabled),
    baselineGlobalEnabled: globalEnabled ?? null,
  };
}

function branchState(
  sessionManager: ExtensionContext["sessionManager"],
  baseline: OverseerState,
): OverseerState {
  let cur = baseline;
  for (const e of getDeferredBranch(sessionManager)) {
    if (isRecord(e) && e.type === "custom" && e.customType === OVERSEER_ENTRY_TYPE) {
      const d = e.data;
      if (isRecord(d) && typeof d.enabled === "boolean") {
        const rawModel = d.model !== undefined ? d.model : d.worker;
        let model = cur.model;
        if (rawModel === null) {
          model = baseline.model;
        } else if (rawModel !== undefined) {
          model = normModel(rawModel, cur.model);
        }
        const rawJudge = d.reviewer !== undefined ? d.reviewer : d.judge;
        let judge = cur.judge;
        if (rawJudge === null) {
          judge = baseline.judge;
        } else if (rawJudge !== undefined) {
          judge = strOr(rawJudge, cur.judge);
        }
        cur = {
          enabled: d.enabled,
          model,
          judge,
          ...shadowSettings(baseline),
          structuralCheckpoints: cur.structuralCheckpoints,
        };
      }
    }
  }
  return cur;
}

function completions(
  prefix: string,
  choices: readonly string[],
): Array<{ value: string; label: string }> | null {
  const p = prefix.trim().toLowerCase();
  const out = choices
    .filter((c) => c.toLowerCase().startsWith(p))
    .map((value) => ({ value, label: value }));
  return out.length > 0 ? out : null;
}

const toggleChoices = {
  on: "Turn on Overseer for this session",
  off: "Turn off Overseer for this session",
  status: "Show this session and the default for new sessions",
  global: "Toggle Overseer for new sessions only",
  "global on": "Turn on Overseer for new sessions only",
  "global off": "Turn off Overseer for new sessions only",
  "global status": "Show the default for new sessions and this session",
  "global reset": "Use Pi settings for new sessions",
};

function parseToggle(args: string) {
  const tokens = args.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const isGlobal = (token: string): boolean => token === "global" || token === "--global";
  const verbs = tokens.filter((token) => !isGlobal(token));
  const scopes = tokens.length - verbs.length;
  if (scopes > 1 || verbs.length > 1) {
    return null;
  }
  const global = scopes === 1;
  const [verb = ""] = verbs;
  if (verb !== "" && !Object.hasOwn(toggleChoices, global ? `global ${verb}` : verb)) {
    return null;
  }
  return { global, verb };
}

function toggleCompletions(prefix: string) {
  const input = prefix.trimStart().toLowerCase().replace(/\s+/gu, " ");
  const alias = input.startsWith("--");
  const query = alias ? input.slice(2) : input;
  const items = Object.entries(toggleChoices)
    .filter(([value]) => value.startsWith(query) && (!alias || value.startsWith("global")))
    .map(([choice, description]) => {
      // Pi replaces the entire argument string, even when completing just the verb.
      const value = alias ? `--${choice}` : choice;
      const label = query.startsWith("global ") ? choice.slice("global ".length) : choice;
      return { value, label, description };
    });
  return items.length > 0 ? items : null;
}

interface ReviewContext extends ExtensionContext {
  readonly getContextFilesForDirectory?: (
    directory: string,
  ) => readonly { path: string; content: string }[];
}

export interface ParentReviewSources {
  readonly agentDir: (ctx: ExtensionContext) => string;
  readonly owner: BranchCache<OwnerBranchContext | undefined>;
  readonly snapshotRuns: (() => Promise<readonly ParentRun[]>) | undefined;
}

type ParentSkepticModule = {
  readonly attachParentSkeptic: (
    pi: ExtensionAPI,
    getState: (refresh?: "review") => OverseerState,
    captureRules: (ctx: ReviewContext) => (cwd: string | undefined) => readonly string[],
    sources: ParentReviewSources,
  ) => (scope?: "shadow") => void;
};

export class OverseerController {
  private state: OverseerState = {
    enabled: false,
    model: DEFAULT_OVERSEER_MODEL,
    judge: DEFAULT_OVERSEER_JUDGE,
    structuralCheckpoints: false,
  };
  private toolHost = false;
  private eventDir: string | undefined;
  private baselineGlobalEnabled: boolean | null | undefined;
  private reviewerModels: () => string[] = () => [];
  private promptRules: () => readonly string[] = () => [];
  private promptFilesForDirectory: ReviewContext["getContextFilesForDirectory"];
  private contextPending = false;
  private rulesObserved = false;
  private shadowPublishDirty = false;
  private cancelParentReviews: ReturnType<ParentSkepticModule["attachParentSkeptic"]> | undefined;
  private skepticPromise: Promise<void> | undefined;
  private readonly owner = new BranchCache<OwnerBranchContext | undefined>();
  private readonly pi: ExtensionAPI;
  private readonly attachedBase: (() => string | undefined) | undefined;
  private readonly loadParentSkeptic: () => Promise<ParentSkepticModule>;
  private readonly ensureLiveBase: (() => Promise<string | undefined>) | undefined;
  private readonly snapshotRuns: ParentReviewSources["snapshotRuns"];

  constructor(
    pi: ExtensionAPI,
    attachedBase?: () => string | undefined,
    loadParentSkeptic: () => Promise<ParentSkepticModule> = () =>
      import("./overseer-parent-skeptic.ts"),
    runtime?: {
      ensureLiveBase: () => Promise<string | undefined>;
      snapshotRuns: () => Promise<readonly ParentRun[]>;
    },
  ) {
    this.pi = pi;
    this.attachedBase = attachedBase;
    this.loadParentSkeptic = loadParentSkeptic;
    this.ensureLiveBase = runtime?.ensureLiveBase;
    this.snapshotRuns = runtime?.snapshotRuns;
  }

  private agentDir(ctx: Pick<ExtensionContext, "cwd">): string {
    return resolveAgentDir(
      ctx,
      this.eventDir === undefined ? undefined : { agentDir: this.eventDir },
    );
  }

  private ensureParentSkeptic(): Promise<void> {
    if (this.toolHost || !this.state.enabled || this.state.judge === "off") {
      return Promise.resolve();
    }
    this.skepticPromise ??= (async () => {
      const { attachParentSkeptic } = await this.loadParentSkeptic();
      this.cancelParentReviews = attachParentSkeptic(
        this.pi,
        (refresh) => {
          const state = refresh === "review" ? this.refreshShadow() : this.state;
          return this.toolHost ? { ...state, enabled: false } : state;
        },
        (ctx) => {
          const readFiles = this.promptFilesForDirectory ?? ctx.getContextFilesForDirectory;
          const startup = this.promptRules();
          return (cwd) =>
            cwd === undefined || readFiles === undefined
              ? startup
              : normalizeStandingRuleSections(readFiles(cwd));
        },
        {
          agentDir: (ctx) => this.agentDir(ctx),
          owner: this.owner,
          snapshotRuns: this.snapshotRuns,
        },
      );
    })();
    return this.skepticPromise;
  }

  get current(): OverseerState {
    return this.state;
  }

  get currentStandingRules(): string | undefined {
    const sections = this.promptRules();
    return sections.length === 0 ? undefined : fitStandingRuleSections(sections, MAX_RULE_CHARS);
  }

  private refreshShadow(base = this.attachedBase?.()): OverseerState {
    if (this.toolHost) {
      return this.state;
    }
    const next = shadowSettings(overseerConfig(hostSettings(this.pi)));
    const { shadowJudge, shadowReceiptPath, ...branch } = this.state;
    const changed =
      shadowJudge !== next.shadowJudge || shadowReceiptPath !== next.shadowReceiptPath;
    if (changed) {
      this.cancelParentReviews?.("shadow");
      this.state = { ...branch, ...next };
      this.shadowPublishDirty = true;
    }
    if (this.shadowPublishDirty && base !== undefined) {
      try {
        writeLiveOverseer(base, {
          ...this.state,
          baselineGlobalEnabled: this.baselineGlobalEnabled,
        });
        this.shadowPublishDirty = false;
      } catch {
        // Retry child publication on the next refresh without interrupting production review.
      }
    }
    return this.state;
  }

  syncLiveContext(ctx: ExtensionContext, base = this.attachedBase?.()): string | undefined {
    if (this.toolHost) {
      return;
    }
    this.refreshShadow(base);
    if (!this.state.enabled) {
      return;
    }
    const ownerContext = this.owner.read(
      ctx.sessionManager,
      captureOwnerBranchContext,
    )?.ownerConversation;
    if (base !== undefined) {
      writeLiveOverseerContext(base, {
        ownerContext,
        standingRules: this.currentStandingRules,
        preserveStandingRules: !this.rulesObserved,
      });
    }
    return ownerContext;
  }

  private flushContext(ctx: ExtensionContext): void {
    if (this.state.enabled) {
      this.promptRules();
    }
    if (this.contextPending) {
      this.syncLiveContext(ctx);
      this.contextPending = false;
    } else if (this.state.enabled) {
      this.refreshShadow();
    }
  }

  publishLive(base: string, ctx: ExtensionContext, force = false): void {
    if (this.toolHost) {
      return;
    }
    if (!this.state.enabled) {
      clearLiveOverseerContext(base);
    }
    if (!force && !this.shouldPublishOnSync(base)) {
      return;
    }
    this.syncLiveContext(ctx, base);
    writeLiveOverseer(base, { ...this.state, baselineGlobalEnabled: this.baselineGlobalEnabled });
    this.shadowPublishDirty = false;
  }

  private shouldPublishOnSync(base: string): boolean {
    return (
      this.state.enabled ||
      this.baselineGlobalEnabled === false ||
      this.state.judge !== DEFAULT_OVERSEER_JUDGE ||
      this.state.structuralCheckpoints === true ||
      fs.existsSync(path.join(base, OVERSEER_STATE_FILE))
    );
  }

  private render(ctx: ExtensionContext): void {
    if (!ctx.hasUI) {
      return;
    }
    if (this.toolHost) {
      ctx.ui.setStatus("overseer", undefined);
      return;
    }
    const configured = overseerFromSettings(hostSettings(this.pi));
    const enabled = readGlobalOverseerEnabled(this.agentDir(ctx)) ?? configured.enabled;
    let label: string | undefined;
    if (this.state.enabled && this.state.judge !== configured.judge) {
      label = `overseer: judge ${this.state.judge}`;
    } else if (this.state.enabled !== enabled) {
      label = `overseer: ${this.state.enabled ? "on" : "off"}`;
    }
    ctx.ui.setStatus("overseer", label === undefined ? undefined : ctx.ui.theme.fg("dim", label));
  }

  private sync(
    ctx: ExtensionContext,
    event: SessionStartEvent | "tree",
  ): Promise<void> | undefined {
    this.cancelParentReviews?.();
    this.owner.clear();
    this.promptFilesForDirectory = undefined;
    this.contextPending = false;
    this.shadowPublishDirty = false;
    if (event !== "tree") {
      this.toolHost = isToolHostEvent(event);
      this.eventDir = eventAgentDir(event);
      this.rulesObserved = event.reason === "new" || event.reason === "fork";
    }
    const defaults = sessionDefaults(this.pi, ctx, event);
    this.reviewerModels = () =>
      ctx.scopedModels.length > 0
        ? ctx.scopedModels.map(
            ({ model, thinkingLevel }) =>
              `${model.provider}/${model.id}${thinkingLevel === undefined ? "" : `:${thinkingLevel}`}`,
          )
        : ctx.modelRegistry.getAvailable().map(({ provider, id }) => `${provider}/${id}`);
    this.baselineGlobalEnabled = defaults.baselineGlobalEnabled;
    this.state = branchState(ctx.sessionManager, defaults.state);
    this.render(ctx);
    if (this.toolHost) {
      return undefined;
    }
    const base = this.attachedBase?.();
    if (base !== undefined) {
      this.publishLive(base, ctx);
    }
    if (this.state.enabled && this.state.judge !== "off") {
      return this.ensureParentSkeptic();
    }
    return undefined;
  }

  private async save(
    next: OverseerState,
    ctx: ExtensionContext,
    change: { readonly model?: string | null; readonly judge?: string | null } = {},
  ): Promise<void> {
    if (!next.enabled || next.judge !== this.state.judge || this.toolHost) {
      this.cancelParentReviews?.();
    }
    this.state = next;
    this.pi.appendEntry(OVERSEER_ENTRY_TYPE, {
      version: 1 as const,
      enabled: next.enabled,
      ...(change.model === undefined ? {} : { model: change.model }),
      ...(change.judge === undefined ? {} : { judge: change.judge, reviewer: change.judge }),
    });
    this.render(ctx);
    if (this.toolHost) {
      return;
    }
    const base = this.attachedBase?.() ?? (await this.ensureLiveBase?.());
    if (base !== undefined) {
      this.publishLive(base, ctx, true);
      notifyInventory(base);
    }
  }

  private line(newSessions: boolean): string {
    const { enabled, model, judge } = this.state;
    const scope =
      this.pi.getFlag("overseer") === true && !newSessions
        ? "global: off, --overseer flag active"
        : `new sessions: ${newSessions ? "on" : "off"}`;
    return `Overseer mode: ${enabled ? "on" : "off"} (${scope}; this branch model: ${model}; this branch reviewer: ${judge})`;
  }

  private setGlobal(
    ctx: ExtensionCommandContext,
    agentDir: string,
    next: boolean | undefined,
    fromSettings: boolean,
  ): void {
    try {
      writeGlobalOverseerEnabled(agentDir, next);
    } catch (error) {
      ctx.ui.notify(`Could not save the global Overseer default: ${errorMessage(error)}`, "error");
      return;
    }
    const current = this.state.enabled ? "on" : "off";
    this.render(ctx);
    ctx.ui.notify(
      next === undefined
        ? `Global overseer default reset to Pi settings (${fromSettings ? "on" : "off"}; new sessions only; this session: ${current})`
        : `Global overseer default: ${next ? "on" : "off"} (new sessions only; this session ${this.state.enabled === next ? "is" : "stays"} ${current})`,
      "info",
    );
  }

  private async onToggle(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const parsed = parseToggle(args);
    if (parsed === null) {
      ctx.ui.notify(
        "Usage: /overseer [on|off|status] or /overseer global [on|off|status|reset]",
        "warning",
      );
      return;
    }
    const { global, verb } = parsed;
    const agentDir = this.agentDir(ctx);
    const fromSettings = overseerFromSettings(hostSettings(this.pi)).enabled;
    const newSessions = readGlobalOverseerEnabled(agentDir) ?? fromSettings;
    if (verb === "status") {
      ctx.ui.notify(this.line(newSessions), "info");
      return;
    }
    const current = global ? newSessions : this.state.enabled;
    const enabled = verb === "" ? !current : verb === "on";
    if (global) {
      this.setGlobal(ctx, agentDir, verb === "reset" ? undefined : enabled, fromSettings);
      return;
    }
    const saved = this.save({ ...this.state, enabled }, ctx);
    ctx.ui.notify(this.line(newSessions), "info");
    await Promise.all([saved, this.ensureParentSkeptic()]);
  }

  private onModel(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const s = args.trim();
    const low = s.toLowerCase();
    const defaults = overseerFromSettings(hostSettings(this.pi));
    if (s === "" || low === "status") {
      ctx.ui.notify(
        `Overseer model for this branch: ${this.state.model} (new-session default: ${defaults.model})`,
        "info",
      );
      return Promise.resolve();
    }
    if (low === "reset") {
      const model = defaults.model;
      const saved = this.save({ ...this.state, model }, ctx, { model: null });
      ctx.ui.notify(
        `Overseer model for this branch reset to new-session default: ${model}`,
        "info",
      );
      return saved;
    }
    if (low === "inherit") {
      const saved = this.save({ ...this.state, model: "inherit" }, ctx, { model: "inherit" });
      ctx.ui.notify("Overseer model for this branch set to inherit", "info");
      return saved;
    }
    if (!validSpec(s)) {
      ctx.ui.notify(
        "Model must be 'inherit', provider/model[:thinking], 'reset', or 'status'.",
        "warning",
      );
      return Promise.resolve();
    }
    const saved = this.save({ ...this.state, model: s }, ctx, { model: s });
    ctx.ui.notify(`Overseer model for this branch set to ${s}`, "info");
    return saved;
  }

  private async onReviewer(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const s = args.trim();
    const low = s.toLowerCase();
    const defaults = overseerFromSettings(hostSettings(this.pi));
    if (s === "" || low === "status") {
      ctx.ui.notify(
        `Overseer reviewer for this branch: ${this.state.judge} (new-session default: ${defaults.judge})`,
        "info",
      );
      return;
    }
    if (low === "reset") {
      const judge = defaults.judge;
      const saved = this.save({ ...this.state, judge }, ctx, { judge: null });
      ctx.ui.notify(
        `Overseer reviewer for this branch reset to new-session default: ${judge}`,
        "info",
      );
      await Promise.all([saved, this.ensureParentSkeptic()]);
      return;
    }
    const judge = reviewerList(s);
    if (!validReviewerList(judge)) {
      ctx.ui.notify(
        "Usage: /overseer-judge [auto|off|provider/model[:thinking][,auto,...]|reset|status]",
        "warning",
      );
      return;
    }
    const saved = this.save({ ...this.state, judge }, ctx, { judge });
    ctx.ui.notify(`Overseer reviewer for this branch set to ${judge}`, "info");
    await Promise.all([saved, this.ensureParentSkeptic()]);
  }

  prepareDelegation(_input: DelegateInput): PreparedOverseerDelegation {
    if (this.toolHost) {
      return {};
    }
    return prepareOverseerFromState(this.refreshShadow());
  }

  register(): void {
    registerParentEdits(this.pi, () => (this.state.enabled ? this.attachedBase?.() : undefined));
    this.pi.registerFlag("overseer", {
      description: "Start with overseer mode enabled",
      type: "boolean",
      default: false,
    });
    this.pi.on("session_start", (event, ctx) => {
      this.promptRules = () => [];
      return this.sync(ctx, event);
    });
    this.pi.on("session_tree", (_e, ctx) => this.sync(ctx, "tree"));
    this.pi.on("session_shutdown", (event, ctx) => {
      if (event.reason !== "reload") {
        sessionBaselines.delete(ctx.sessionManager.getSessionId());
      }
    });
    this.pi.on("before_agent_start", async ({ systemPromptOptions }, ctx: ReviewContext) => {
      const { sections } = systemPromptOptions;
      // This reader retains the run's prompt after settlement and still projects the live branch.
      this.promptFilesForDirectory = ctx.getContextFilesForDirectory;
      // Later handlers can replace the files, and the host can refresh them in
      // place between requests. Keep a value snapshot, not the array identity.
      let files: readonly { path: string; content: string }[] = [];
      let rules: readonly string[] | undefined;
      this.promptRules = () => {
        const current = systemPromptOptions.contextFiles;
        if (
          rules === undefined ||
          current.length !== files.length ||
          current.some(
            (file, i) => files[i]?.path !== file.path || files[i].content !== file.content,
          )
        ) {
          files = current.map((file) => ({ path: file.path, content: file.content }));
          rules = normalizeStandingRuleSections(files);
          this.contextPending = true;
        }
        return rules;
      };
      this.rulesObserved = true;
      this.contextPending = true;
      if (this.state.enabled && !this.toolHost) {
        sections.overseer = PROMPT_SECTION;
        await this.ensureParentSkeptic();
      } else {
        delete sections.overseer;
      }
    });
    // Pi emits turn_start, message_end and tool_result before the corresponding
    // journal append. Refresh from the admitted branch before the next request or at turn end.
    this.pi.on("message_end", ({ message }) => {
      if (
        message.role === "user" ||
        (message.role === "custom" && message.customType === STEERED_QUESTION_REPLY)
      ) {
        this.contextPending = true;
      }
    });
    this.pi.on("tool_result", (event) => {
      if (event.toolName === "ask_question" && !event.isError) {
        this.contextPending = true;
      }
    });
    // Read the admitted journal, not the request transcript, after conversation transforms.
    turnEvents(this.pi).on("context_with_system", (_event, ctx) => this.flushContext(ctx), {
      readOnly: true,
    });
    this.pi.on("turn_end", (_event, ctx) => this.flushContext(ctx));
    this.pi.registerCommand("overseer", {
      description: "Set or inspect Overseer for this session or globally for new sessions",
      getArgumentCompletions: toggleCompletions,
      handler: (args, ctx) => this.onToggle(args, ctx),
    });
    this.pi.registerCommand("overseer-model", {
      description:
        "Set or inspect this branch's Overseer child model (/overseer-model <inherit|provider/model[:thinking]|reset|status>); reset follows the new-session default",
      getArgumentCompletions: (p) =>
        completions(p, ["inherit", "status", "reset", ...this.reviewerModels()]),
      handler: (args, ctx) => this.onModel(args, ctx),
    });
    for (const name of ["overseer-judge", "overseer-reviewer"]) {
      this.pi.registerCommand(name, {
        description:
          name === "overseer-judge"
            ? "Set or inspect this branch's ordered Overseer reviewers (provider/model[:thinking],auto), off, reset, or status"
            : "Alias for /overseer-judge (this branch)",
        getArgumentCompletions: (p) =>
          completions(p, ["auto", "off", "status", "reset", ...this.reviewerModels()]),
        handler: (args, ctx) => this.onReviewer(args, ctx),
      });
    }
  }
}
