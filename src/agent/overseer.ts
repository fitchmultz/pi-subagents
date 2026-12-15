import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  UsageRecord,
} from "@earendil-works/pi-coding-agent";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isRecord, recordAt, type UnknownRecord } from "../shared/unknown.ts";
import {
  overseerLiveContextSchema,
  overseerLiveStateSchema,
  THINKING_LEVELS,
  type Launch,
  type OverseerLaunch,
  type OverseerLiveContext,
} from "./contracts.ts";
import { notifyInventory } from "./inventory-events.ts";
import { captureOwnerContext, formatStandingRules } from "./overseer-owner-context.ts";
import { read, write } from "./storage.ts";
import type { DelegateInput } from "./tool-schemas.ts";

export const OVERSEER_ENTRY_TYPE = "subagents-overseer";
export const OVERSEER_STATE_FILE = "overseer.json";
export const OVERSEER_CONTEXT_FILE = "overseer-context.json";
export const DEFAULT_OVERSEER_MODEL = "inherit";
export const DEFAULT_OVERSEER_JUDGE = "auto";

export function overseerUsageRecorder(
  pi: Pick<ExtensionAPI, "appendUsage">,
): (record: UsageRecord) => void {
  return (record) => {
    pi.appendUsage(record);
  };
}

/** Live parent overseer state, shared with running children via `<base>/overseer.json`. */
export interface ActiveOverseer {
  readonly enabled: boolean;
  readonly judge: string;
  readonly structuralCheckpoints: boolean;
}

export function writeLiveOverseer(
  base: string,
  state: Pick<OverseerState, "enabled" | "judge" | "structuralCheckpoints">,
): void {
  if (!fs.existsSync(base)) {
    return;
  }
  write(path.join(base, OVERSEER_STATE_FILE), {
    version: 1 as const,
    enabled: state.enabled,
    judge: state.judge,
    reviewer: state.judge,
    structuralCheckpoints: state.structuralCheckpoints === true,
    updatedAt: Date.now(),
  });
}

export function writeLiveOverseerContext(
  base: string,
  context: {
    readonly ownerContext?: string | undefined;
    readonly standingRules?: string | undefined;
  },
): void {
  if (!fs.existsSync(base)) {
    return;
  }
  write(path.join(base, OVERSEER_CONTEXT_FILE), {
    version: 1,
    ownerContext: context.ownerContext,
    standingRules: context.standingRules,
    updatedAt: Date.now(),
  });
}

export function readLiveOverseerContext(base: string): OverseerLiveContext | undefined {
  return read(path.join(base, OVERSEER_CONTEXT_FILE), overseerLiveContextSchema);
}

export function clearLiveOverseerContext(base: string): void {
  fs.rmSync(path.join(base, OVERSEER_CONTEXT_FILE), { force: true });
}

export function activeOverseer(base: string, launch: Pick<Launch, "overseer">): ActiveOverseer {
  const live = read(path.join(base, OVERSEER_STATE_FILE), overseerLiveStateSchema);
  const source = live ?? launch.overseer;
  return {
    enabled: source?.enabled === true,
    judge: source?.reviewer ?? source?.judge ?? DEFAULT_OVERSEER_JUDGE,
    structuralCheckpoints:
      (live?.structuralCheckpoints ?? launch.overseer?.structuralCheckpoints) === true,
  };
}

const PROMPT_SECTION = [
  "Overseer mode is active. Discuss architecture, verify existing language and package primitives before delegating, and keep direct edits to small scripts or surgical fixes.",
  "Spawn independent assignments as parallel children in one batch. Continue the same child for follow-ups. Prefer isolated worktrees for edits.",
  "The Overseer reviewer checks irreversible shell commands before they run and can block conflicts with owner instructions or standing rules. Delegation, steering and Intercom reviews run asynchronously and send non-blocking heads-ups.",
  'Children review changes before shipping and can pause for findings, repeated tool errors or configured structural checkpoints. Answer the exact pause with agent_runs({ action: "continue", id, checkpointId }): omit prompt to approve or add prompt to steer and require another review. Use action: "stop" to stop the run.',
].join("\n");

export interface OverseerState {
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

function hostSettings(
  pi: Pick<ExtensionAPI, "getFlag" | "getSettings">,
): UnknownRecord | undefined {
  try {
    const res: unknown = pi.getSettings();
    return isRecord(res) ? res : undefined;
  } catch {
    return undefined;
  }
}

export function overseerFromSettings(
  settings: UnknownRecord | undefined,
  flagEnabled = false,
): OverseerState {
  const cfg: UnknownRecord = recordAt(recordAt(settings, "subagents"), "overseer") ?? {};
  return {
    enabled: flagEnabled || cfg.enabled === true,
    model: normModel(cfg.model ?? cfg.worker, DEFAULT_OVERSEER_MODEL),
    judge: strOr(cfg.reviewer ?? cfg.judge, DEFAULT_OVERSEER_JUDGE),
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
      ...(state.structuralCheckpoints === true ? { structuralCheckpoints: true } : {}),
    },
  };
}

function defaults(pi: Pick<ExtensionAPI, "getFlag" | "getSettings">): OverseerState {
  return overseerFromSettings(hostSettings(pi), pi.getFlag("overseer") === true);
}

function branchState(
  pi: Pick<ExtensionAPI, "getFlag" | "getSettings">,
  { sessionManager }: Pick<ExtensionContext, "sessionManager">,
): OverseerState {
  let cur = defaults(pi);
  for (const e of getDeferredBranch(sessionManager)) {
    if (isRecord(e) && e.type === "custom" && e.customType === OVERSEER_ENTRY_TYPE) {
      const d = e.data;
      if (isRecord(d) && typeof d.enabled === "boolean") {
        cur = {
          enabled: d.enabled,
          model: normModel(d.model ?? d.worker, cur.model),
          judge: strOr(d.reviewer ?? d.judge, cur.judge),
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

const validSpec = (s: string): boolean => {
  const i = s.indexOf("/");
  return i > 0 && i < s.length - 1 && !/\s/u.test(s);
};

type ParentSkepticModule = {
  readonly attachParentSkeptic: (
    pi: ExtensionAPI,
    getState: () => OverseerState,
    getStandingRules: () => string | undefined,
  ) => () => void;
};

export class OverseerController {
  private state: OverseerState = {
    enabled: false,
    model: DEFAULT_OVERSEER_MODEL,
    judge: DEFAULT_OVERSEER_JUDGE,
    structuralCheckpoints: false,
  };
  private standingRules: string | undefined;
  private contextPending = false;
  private cancelParentReviews: (() => void) | undefined;
  private skepticPromise: Promise<void> | undefined;
  private readonly pi: ExtensionAPI;
  private readonly attachedBase: (() => string | undefined) | undefined;
  private readonly loadParentSkeptic: () => Promise<ParentSkepticModule>;
  private readonly ensureLiveBase: (() => Promise<string | undefined>) | undefined;

  constructor(
    pi: ExtensionAPI,
    attachedBase?: () => string | undefined,
    loadParentSkeptic: () => Promise<ParentSkepticModule> = () =>
      import("./overseer-parent-skeptic.ts"),
    ensureLiveBase?: () => Promise<string | undefined>,
  ) {
    this.pi = pi;
    this.attachedBase = attachedBase;
    this.loadParentSkeptic = loadParentSkeptic;
    this.ensureLiveBase = ensureLiveBase;
  }

  private ensureParentSkeptic(): Promise<void> {
    if (!this.state.enabled || this.state.judge === "off") {
      return Promise.resolve();
    }
    this.skepticPromise ??= (async () => {
      const { attachParentSkeptic } = await this.loadParentSkeptic();
      this.cancelParentReviews = attachParentSkeptic(
        this.pi,
        () => this.state,
        () => this.standingRules,
      );
    })();
    return this.skepticPromise;
  }

  get current(): OverseerState {
    return this.state;
  }

  get currentStandingRules(): string | undefined {
    return this.standingRules;
  }

  syncLiveContext(ctx: ExtensionContext, base = this.attachedBase?.()): void {
    if (!this.state.enabled || base === undefined) {
      return;
    }
    writeLiveOverseerContext(base, {
      ownerContext: captureOwnerContext(ctx.sessionManager),
      standingRules: this.standingRules,
    });
  }

  private flushContext(ctx: ExtensionContext): void {
    if (this.contextPending) {
      this.syncLiveContext(ctx);
      this.contextPending = false;
    }
  }

  publishLive(base: string, ctx: ExtensionContext, force = false): void {
    if (!this.state.enabled) {
      clearLiveOverseerContext(base);
    }
    if (!force && !this.shouldPublishOnSync(base)) {
      return;
    }
    this.syncLiveContext(ctx, base);
    writeLiveOverseer(base, this.state);
  }

  private shouldPublishOnSync(base: string): boolean {
    return (
      this.state.enabled ||
      this.state.judge !== DEFAULT_OVERSEER_JUDGE ||
      this.state.structuralCheckpoints === true ||
      fs.existsSync(path.join(base, OVERSEER_STATE_FILE))
    );
  }

  private render(ctx: ExtensionContext): void {
    if (!ctx.hasUI) {
      return;
    }
    ctx.ui.setStatus(
      "overseer",
      this.state.enabled ? ctx.ui.theme.fg("dim", "overseer") : undefined,
    );
  }

  private sync(ctx: ExtensionContext): Promise<void> | undefined {
    this.cancelParentReviews?.();
    this.contextPending = false;
    this.state = branchState(this.pi, ctx);
    this.render(ctx);
    const base = this.attachedBase?.();
    if (base !== undefined) {
      this.publishLive(base, ctx);
    }
    if (this.state.enabled && this.state.judge !== "off") {
      return this.ensureParentSkeptic();
    }
    return undefined;
  }

  private async save(next: OverseerState, ctx: ExtensionContext): Promise<void> {
    if (!next.enabled || next.judge !== this.state.judge) {
      this.cancelParentReviews?.();
    }
    this.state = next;
    this.pi.appendEntry(OVERSEER_ENTRY_TYPE, {
      version: 1 as const,
      enabled: next.enabled,
      model: next.model,
      judge: next.judge,
      reviewer: next.judge,
    });
    this.render(ctx);
    const base = this.attachedBase?.() ?? (await this.ensureLiveBase?.());
    if (base !== undefined) {
      this.publishLive(base, ctx, true);
      notifyInventory(base);
    }
  }

  private line(): string {
    return this.state.enabled
      ? `Overseer mode: on (model: ${this.state.model}, reviewer: ${this.state.judge})`
      : `Overseer mode: off (configured model: ${this.state.model}, reviewer: ${this.state.judge})`;
  }

  private async onToggle(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const tok = args.trim().toLowerCase();
    if (tok === "status") {
      ctx.ui.notify(this.line(), "info");
      return;
    }
    if (tok !== "" && tok !== "on" && tok !== "off") {
      ctx.ui.notify("Usage: /overseer [on|off|status]", "warning");
      return;
    }
    const saved = this.save(
      { ...this.state, enabled: tok === "" ? !this.state.enabled : tok === "on" },
      ctx,
    );
    ctx.ui.notify(this.line(), "info");
    await Promise.all([saved, this.ensureParentSkeptic()]);
  }

  private onModel(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const s = args.trim();
    const low = s.toLowerCase();
    if (s === "" || low === "status") {
      ctx.ui.notify(`Overseer model: ${this.state.model}`, "info");
      return Promise.resolve();
    }
    if (low === "reset") {
      const model = defaults(this.pi).model;
      const saved = this.save({ ...this.state, model }, ctx);
      ctx.ui.notify(`Overseer model reset to ${model}`, "info");
      return saved;
    }
    if (low === "inherit") {
      const saved = this.save({ ...this.state, model: "inherit" }, ctx);
      ctx.ui.notify("Overseer model set to inherit", "info");
      return saved;
    }
    if (!validSpec(s)) {
      ctx.ui.notify(
        "Model must be 'inherit', provider/model[:thinking], 'reset', or 'status'.",
        "warning",
      );
      return Promise.resolve();
    }
    const saved = this.save({ ...this.state, model: s }, ctx);
    ctx.ui.notify(`Overseer model set to ${s}`, "info");
    return saved;
  }

  private async onReviewer(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const s = args.trim();
    const low = s.toLowerCase();
    if (s === "" || low === "status") {
      ctx.ui.notify(`Overseer reviewer: ${this.state.judge}`, "info");
      return;
    }
    if (low === "reset") {
      const judge = defaults(this.pi).judge;
      const saved = this.save({ ...this.state, judge }, ctx);
      ctx.ui.notify(`Overseer reviewer reset to ${judge}`, "info");
      await Promise.all([saved, this.ensureParentSkeptic()]);
      return;
    }
    if (low !== "auto" && low !== "off" && !validSpec(s)) {
      ctx.ui.notify(
        "Usage: /overseer-reviewer [auto|off|provider/model[:thinking]|reset|status]",
        "warning",
      );
      return;
    }
    const judge = low === "auto" || low === "off" ? low : s;
    const saved = this.save({ ...this.state, judge }, ctx);
    ctx.ui.notify(`Overseer reviewer set to ${judge}`, "info");
    await Promise.all([saved, this.ensureParentSkeptic()]);
  }

  prepareDelegation(_input: DelegateInput): PreparedOverseerDelegation {
    return prepareOverseerFromState(this.state);
  }

  register(): void {
    this.pi.registerFlag("overseer", {
      description: "Start with overseer mode enabled",
      type: "boolean",
      default: false,
    });
    this.pi.on("session_start", (_e, ctx) => {
      this.standingRules = undefined;
      return this.sync(ctx);
    });
    this.pi.on("session_tree", (_e, ctx) => this.sync(ctx));
    this.pi.on("before_agent_start", async (event) => {
      const { sections } = event.systemPromptOptions;
      this.standingRules = formatStandingRules(event.systemPromptOptions.contextFiles);
      this.contextPending = true;
      if (this.state.enabled) {
        sections.overseer = PROMPT_SECTION;
        await this.ensureParentSkeptic();
      } else {
        delete sections.overseer;
      }
    });
    // Pi emits turn_start, message_end and tool_result before the corresponding
    // journal append. Read finalized user messages at request time and answers at turn end.
    this.pi.on("message_end", ({ message }) => {
      if (message.role === "user") {
        this.contextPending = true;
      }
    });
    this.pi.on("tool_result", (event) => {
      if (event.toolName === "ask_question" && !event.isError) {
        this.contextPending = true;
      }
    });
    this.pi.on("context", (_event, ctx) => this.flushContext(ctx));
    this.pi.on("turn_end", (_event, ctx) => this.flushContext(ctx));
    this.pi.registerCommand("overseer", {
      description: "Toggle or inspect overseer mode (/overseer [on|off|status])",
      getArgumentCompletions: (p) => completions(p, ["on", "off", "status"]),
      handler: (args, ctx) => this.onToggle(args, ctx),
    });
    this.pi.registerCommand("overseer-model", {
      description:
        "Set or inspect the default overseer child model (/overseer-model <inherit|provider/model[:thinking]|reset|status>)",
      getArgumentCompletions: (p) => completions(p, ["inherit", "status", "reset"]),
      handler: (args, ctx) => this.onModel(args, ctx),
    });
    for (const name of ["overseer-reviewer", "overseer-judge"]) {
      this.pi.registerCommand(name, {
        description:
          "Set or inspect the Overseer reviewer: auto, off, provider/model[:thinking], reset or status",
        getArgumentCompletions: (p) =>
          completions(p, [
            "auto",
            "off",
            "status",
            "reset",
            "cloudflare-ai-gateway/claude-haiku-5-5:low",
            "cloudflare-ai-gateway/gpt-6-luna:medium",
            "google/gemini-3.8-flash:medium",
            "google/gemini-4-hydrogen:medium",
          ]),
        handler: (args, ctx) => this.onReviewer(args, ctx),
      });
    }
  }
}
