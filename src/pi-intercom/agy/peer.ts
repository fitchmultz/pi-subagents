import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import type { IntercomConfig } from "../config.ts";
import type { HookDispatchOutcome } from "../harness/daemon-protocol.ts";
import { ExternalPeer } from "../harness/peer.ts";
import type { ReportToolProgress } from "../harness/peer-tools.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import type { IntercomTransport } from "../transport.ts";
import { sendViaAgentApi } from "./delivery.ts";
import { applyHookTransition, type AgyHookInput } from "./inbound-queue.ts";
import { agyPeerId, readWakeCredentials } from "./paths.ts";
import { readAgyLastMessage } from "./transcript.ts";

export type { AgyHookInput } from "./inbound-queue.ts";

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" ? value : undefined;
}

export class AgyPeer {
  readonly conversationId: string;
  readonly peerId: string;
  private readonly peer: ExternalPeer;
  private hookGeneration = 0;

  constructor(
    conversationId: string,
    config: IntercomConfig,
    initial: {
      readonly cwd: string;
      readonly transcriptPath?: string | undefined;
      readonly modelName?: string | undefined;
      readonly title?: string | undefined;
    },
  ) {
    this.conversationId = conversationId;
    this.peerId = agyPeerId(conversationId);
    this.peer = new ExternalPeer(
      conversationId,
      config,
      {
        harness: "agy",
        wakeStatusNote: (id) =>
          readWakeCredentials(id) !== undefined
            ? "Idle wake: Ready (agentapi)"
            : "Idle wake: Pending first shell command (active-turn hook delivery active)",
        deliverWake: async (id, title, text) => {
          const credentials = readWakeCredentials(id);
          if (!credentials) {
            return { ok: false, reason: "no_wake_credentials" };
          }
          return await sendViaAgentApi(credentials, id, title, text);
        },
        readLastMessage: (_id, transcriptPath, session, query) =>
          readAgyLastMessage(transcriptPath, session, query),
      },
      initial,
    );
  }

  get currentStatus(): string {
    return this.peer.currentStatus;
  }

  get isIdle(): boolean {
    return this.peer.isIdle;
  }

  get canRetireWhenIdle(): boolean {
    return this.peer.canRetireWhenIdle;
  }

  start(): void {
    this.peer.start();
  }

  ensureConnected(): Promise<IntercomTransport> {
    return this.peer.ensureConnected();
  }

  updateMetadata(update: {
    readonly cwd?: string | undefined;
    readonly transcriptPath?: string | undefined;
    readonly modelName?: string | undefined;
    readonly title?: string | undefined;
  }): void {
    this.peer.updateMetadata(update);
  }

  onHookEvent(input: AgyHookInput): HookDispatchOutcome {
    this.peer.updateMetadata({
      cwd: nonEmpty(input.cwd) ?? nonEmpty(input.workspacePaths?.[0]),
      transcriptPath: nonEmpty(input.transcriptPath),
      modelName: nonEmpty(input.modelName),
    });
    const outcome = applyHookTransition(input, this.peer.queue);
    if (outcome.status !== undefined) {
      this.peer.setStatus(outcome.status);
      this.hookGeneration += 1;
    }
    if (input.hookEventName === "Stop" && outcome.batch) {
      const generation = this.hookGeneration;
      return {
        ...outcome,
        onRollback: () => {
          if (this.hookGeneration === generation && input.fullyIdle !== false) {
            this.peer.setStatus("idle");
          }
          this.peer.deliverQueuedWake();
        },
      };
    }
    return outcome;
  }

  executeTool(
    params: IntercomToolParams,
    signal: AbortSignal | undefined,
    onProgress?: ReportToolProgress,
  ): Promise<ToolResultLike> {
    return this.peer.executeTool(params, signal, onProgress);
  }

  executeDelegate(params: DelegateInput, signal: AbortSignal | undefined): Promise<ToolResultLike> {
    return this.peer.executeDelegate(params, signal);
  }

  executeAgentRuns(params: RunsInput, signal?: AbortSignal): Promise<ToolResultLike> {
    return this.peer.executeAgentRuns(params, signal);
  }

  close(): Promise<void> {
    return this.peer.close();
  }
}
