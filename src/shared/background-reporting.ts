import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getPiAgentDir } from "../pi-intercom/agent-dir.ts";

const MAX_EPISODES = 512;

/** One active failure per owner. Recovery is established by the owner, not by the reporter. */
export class BackgroundReporter {
  private readonly episodes = new Map<string, string>();
  private readonly context: () => ExtensionContext | null | undefined;
  private agentDir?: string | undefined;
  /** Running uses the live context; shutdown selects the sink that is still safe. */
  private phase:
    | { readonly kind: "running" }
    | { readonly kind: "shutdown"; readonly console: boolean; readonly agentDir: string } = {
    kind: "running",
  };
  constructor(context: () => ExtensionContext | null | undefined) {
    this.context = context;
  }
  setAgentDir(dir: string | undefined): void {
    this.agentDir = dir;
  }
  start(): void {
    this.episodes.clear();
    this.phase = { kind: "running" };
  }
  shutdown(): void {
    let console: boolean;
    try {
      console = this.context()?.hasUI === false;
    } catch {
      console = false;
    }
    this.phase = { kind: "shutdown", console, agentDir: this.agentDir ?? getPiAgentDir() };
  }
  recover(owner: string): void {
    this.episodes.delete(owner);
  }
  private published(owner: string | undefined, message: string): void {
    if (owner !== undefined) {
      this.episodes.delete(owner);
      this.episodes.set(owner, message);
      if (this.episodes.size > MAX_EPISODES) {
        const oldest = this.episodes.keys().next();
        if (oldest.done !== true) {
          this.episodes.delete(oldest.value);
        }
      }
    }
  }
  private repeated(owner: string | undefined, message: string): boolean {
    if (owner === undefined || this.episodes.get(owner) !== message) {
      return false;
    }
    this.published(owner, message);
    return true;
  }
  report(
    owner: string | undefined,
    message: string,
    severity: "warning" | "error" = "error",
  ): void {
    if (this.repeated(owner, message)) {
      return;
    }
    const phase = this.phase;
    try {
      const ctx = phase.kind === "running" ? this.context() : undefined;
      if (ctx?.hasUI === true) {
        ctx.ui.notify(message, severity);
        this.published(owner, message);
        return;
      }
      if (ctx?.hasUI === false || (phase.kind === "shutdown" && phase.console)) {
        console.error(message);
        this.published(owner, message);
        return;
      }
    } catch {
      // The context or stderr may already be closed; fall back to the diagnostic file.
    }
    // Pi may have already stopped its renderer during session_shutdown. Never write to the terminal.
    try {
      const agentDir =
        phase.kind === "shutdown" ? phase.agentDir : (this.agentDir ?? getPiAgentDir());
      const dir = path.join(agentDir, "intercom");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(
        path.join(dir, "background-errors.log"),
        `${new Date().toISOString()} ${message}\n`,
        { mode: 0o600 },
      );
      this.published(owner, message);
    } catch {
      // No terminal write is safe here; the diagnostic store itself may be unavailable.
    }
  }
}
