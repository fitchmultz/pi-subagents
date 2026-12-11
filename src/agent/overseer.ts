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
  overseerLiveStateSchema,
  THINKING_LEVELS,
  type Launch,
  type OverseerLaunch,
} from "./contracts.ts";
import { notifyInventory } from "./inventory-events.ts";
import { read, write } from "./storage.ts";
import type { DelegateInput } from "./tool-schemas.ts";

export const OVERSEER_ENTRY_TYPE = "subagents-overseer";
export const OVERSEER_STATE_FILE = "overseer.json";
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
    structuralCheckpoints: state.structuralCheckpoints === true,
    updatedAt: Date.now(),
  });
}

export function activeOverseer(base: string, launch: Pick<Launch, "overseer">): ActiveOverseer {
  const live = read(path.join(base, OVERSEER_STATE_FILE), overseerLiveStateSchema);
  if (live !== undefined) {
    return {
      enabled: live.enabled,
      judge: live.judge,
      structuralCheckpoints:
        (live.structuralCheckpoints ?? launch.overseer?.structuralCheckpoints) === true,
    };
  }
  return {
    enabled: launch.overseer?.enabled === true,
    judge: launch.overseer?.judge ?? DEFAULT_OVERSEER_JUDGE,
    structuralCheckpoints: launch.overseer?.structuralCheckpoints === true,
  };
}

const PROMPT_SECTION = [
  "Overseer mode is active. Discuss architecture, verify existing language and package primitives before delegating, and keep direct edits to small scripts or surgical fixes.",
  'For independent lanes, spawn parallel children inheriting the parent model; if a lane needs recon first, start it with `readOnly: true` and lower `thinking`, then promote that same warm child into implementation via `agent_runs` `action="continue"` (`readOnly: false`, higher `thinking`, optional `cwd`). Editing children work freely in plain English without rigid file-glob contracts (prefer isolated worktrees).',
  "Before delegating, steering a child, or running high-impact shell commands (PR merges, pushes, publishes, deploys, destructive git), the parent skeptic checks the action against the owner's messages and blocks grounded contradictions.",
  'Children pause on grounded skeptic findings with quoted hunks (mid-run and pre-ship) and tool-error loops (plus early shape check and unconditional final diff when `structuralCheckpoints` is enabled). Answer pauses with `agent_runs` `action="continue"` (omit `prompt` to approve and resume, or include `prompt` to steer with corrections) or `action="stop"`.',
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

export {
  captureOwnerBranchContext,
  captureOwnerContext,
  type OwnerBranchContext,
} from "./overseer-owner-context.ts";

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
  const cfg = recordAt(recordAt(settings, "subagents"), "overseer");
  return {
    enabled: typeof cfg?.enabled === "boolean" ? cfg.enabled : flagEnabled,
    model: normModel(cfg?.model ?? cfg?.worker, DEFAULT_OVERSEER_MODEL),
    judge: strOr(cfg?.judge, DEFAULT_OVERSEER_JUDGE),
    structuralCheckpoints: cfg?.structuralCheckpoints === true,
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
          judge: strOr(d.judge, cur.judge),
          structuralCheckpoints:
            typeof d.structuralCheckpoints === "boolean"
              ? d.structuralCheckpoints
              : cur.structuralCheckpoints,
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
  readonly attachParentSkeptic: (pi: ExtensionAPI, getState: () => OverseerState) => void;
};

export class OverseerController {
  private state: OverseerState = {
    enabled: false,
    model: DEFAULT_OVERSEER_MODEL,
    judge: DEFAULT_OVERSEER_JUDGE,
    structuralCheckpoints: false,
  };
  private skepticAttached = false;
  private skepticPromise: Promise<void> | undefined;
  private readonly pi: ExtensionAPI;
  private readonly attachedBase: (() => string | undefined) | undefined;
  private readonly loadParentSkeptic: () => Promise<ParentSkepticModule>;

  constructor(
    pi: ExtensionAPI,
    attachedBase?: () => string | undefined,
    loadParentSkeptic: () => Promise<ParentSkepticModule> = () =>
      import("./overseer-parent-skeptic.ts"),
  ) {
    this.pi = pi;
    this.attachedBase = attachedBase;
    this.loadParentSkeptic = loadParentSkeptic;
  }

  private ensureParentSkeptic(): Promise<void> {
    if (this.skepticAttached || !this.state.enabled || this.state.judge === "off") {
      return Promise.resolve();
    }
    this.skepticPromise ??= (async () => {
      const { attachParentSkeptic } = await this.loadParentSkeptic();
      if (!this.skepticAttached) {
        this.skepticAttached = true;
        attachParentSkeptic(this.pi, () => this.state);
      }
    })();
    return this.skepticPromise;
  }

  get current(): OverseerState {
    return this.state;
  }

  publishLive(base: string): void {
    if (!this.shouldPublishOnSync(base)) {
      return;
    }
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

  private publishIfAttached(options: { readonly force: boolean; readonly notify: boolean }): void {
    const base = this.attachedBase?.();
    if (base === undefined) {
      return;
    }
    if (!options.force && !this.shouldPublishOnSync(base)) {
      return;
    }
    writeLiveOverseer(base, this.state);
    if (options.notify) {
      notifyInventory(base);
    }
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
    this.state = branchState(this.pi, ctx);
    this.render(ctx);
    this.publishIfAttached({ force: false, notify: false });
    if (this.state.enabled && this.state.judge !== "off") {
      return this.ensureParentSkeptic();
    }
    return undefined;
  }

  private save(next: OverseerState, ctx: ExtensionContext): void {
    this.state = next;
    this.pi.appendEntry(OVERSEER_ENTRY_TYPE, { version: 1 as const, ...next });
    this.render(ctx);
    this.publishIfAttached({ force: true, notify: true });
  }

  private line(): string {
    return this.state.enabled
      ? `Overseer mode: on (model: ${this.state.model}, judge: ${this.state.judge})`
      : `Overseer mode: off (configured model: ${this.state.model}, judge: ${this.state.judge})`;
  }

  private onToggle(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const tok = args.trim().toLowerCase();
    if (tok === "status") {
      ctx.ui.notify(this.line(), "info");
      return Promise.resolve();
    }
    if (tok !== "" && tok !== "on" && tok !== "off") {
      ctx.ui.notify("Usage: /overseer [on|off|status]", "warning");
      return Promise.resolve();
    }
    this.save({ ...this.state, enabled: tok === "" ? !this.state.enabled : tok === "on" }, ctx);
    ctx.ui.notify(this.line(), "info");
    return this.ensureParentSkeptic();
  }

  private onModel(args: string, ctx: ExtensionCommandContext): void {
    const s = args.trim();
    const low = s.toLowerCase();
    if (s === "" || low === "status") {
      ctx.ui.notify(`Overseer model: ${this.state.model}`, "info");
      return;
    }
    if (low === "reset") {
      const model = defaults(this.pi).model;
      this.save({ ...this.state, model }, ctx);
      ctx.ui.notify(`Overseer model reset to ${model}`, "info");
      return;
    }
    if (low === "inherit") {
      this.save({ ...this.state, model: "inherit" }, ctx);
      ctx.ui.notify("Overseer model set to inherit", "info");
      return;
    }
    if (!validSpec(s)) {
      ctx.ui.notify(
        "Model must be 'inherit', provider/model[:thinking], 'reset', or 'status'.",
        "warning",
      );
      return;
    }
    this.save({ ...this.state, model: s }, ctx);
    ctx.ui.notify(`Overseer model set to ${s}`, "info");
  }

  private onJudge(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const s = args.trim();
    const low = s.toLowerCase();
    if (s === "" || low === "status") {
      ctx.ui.notify(`Overseer judge: ${this.state.judge}`, "info");
      return Promise.resolve();
    }
    if (low === "reset") {
      const judge = defaults(this.pi).judge;
      this.save({ ...this.state, judge }, ctx);
      ctx.ui.notify(`Overseer judge reset to ${judge}`, "info");
      return this.ensureParentSkeptic();
    }
    if (low !== "auto" && low !== "off" && !validSpec(s)) {
      ctx.ui.notify(
        "Judge must be 'auto', 'off', provider/model[:thinking], 'reset', or 'status'.",
        "warning",
      );
      return Promise.resolve();
    }
    const judge = low === "auto" || low === "off" ? low : s;
    this.save({ ...this.state, judge }, ctx);
    ctx.ui.notify(`Overseer judge set to ${judge}`, "info");
    return this.ensureParentSkeptic();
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
    this.pi.on("session_start", (_e, ctx) => this.sync(ctx));
    this.pi.on("session_tree", (_e, ctx) => this.sync(ctx));
    this.pi.on("before_agent_start", async (event) => {
      const { sections } = event.systemPromptOptions;
      if (this.state.enabled) {
        sections.overseer = PROMPT_SECTION;
        if (this.state.judge !== "off") {
          await this.ensureParentSkeptic();
        }
      } else {
        delete sections.overseer;
      }
    });
    this.pi.registerCommand("overseer", {
      description: "Toggle or inspect overseer mode (/overseer [on|off|status])",
      getArgumentCompletions: (p) => completions(p, ["on", "off", "status"]),
      handler: (args, ctx) => this.onToggle(args, ctx),
    });
    this.pi.registerCommand("overseer-model", {
      description:
        "Set or inspect the default overseer child model (/overseer-model <inherit|provider/model[:thinking]|reset|status>)",
      getArgumentCompletions: (p) => completions(p, ["inherit", "status", "reset"]),
      handler: (args, ctx) => {
        this.onModel(args, ctx);
        return Promise.resolve();
      },
    });
    this.pi.registerCommand("overseer-judge", {
      description:
        "Set or inspect the overseer skeptic model (/overseer-judge <auto|off|provider/model[:thinking]|reset|status>)",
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
      handler: (args, ctx) => this.onJudge(args, ctx),
    });
  }
}
