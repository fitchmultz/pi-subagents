import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  str,
  tuple,
  union,
  unknown,
  type Static,
} from "@earendil-works/pi-schema";
import { agentObservationSocketPath } from "../pi-intercom/broker/paths.ts";
import { createMessageReader, writeFrame } from "../pi-intercom/broker/framing.ts";
import { assertValid } from "../shared/schema.ts";
import type { ObservationIdentity } from "./observation.ts";
import type { Launch } from "./contracts.ts";
import type { TranscriptEnd } from "./observe-model.ts";
export type Watch = {
  launch: Launch;
  identity?: ObservationIdentity | undefined;
  transcriptEnd?: TranscriptEnd | undefined;
};

const activitySchema = obj(
  {
    phase: str(),
    tools: arr(str()),
    running: opt(int({ minimum: 0 })),
    provider: opt(str()),
    model: opt(str()),
    thinking: opt(str()),
  },
  { open: true },
);
const nullableString = nullable(str());
const settlementSchema = tuple([num(), str(), nullable(num()), nullableString]);
const blockSchema = union([
  tuple([
    int({ minimum: 0, maximum: 255 }),
    oneOf(["text", "thinking"]),
    int({ minimum: 0 }),
    str(),
  ]),
  tuple([int({ minimum: 0, maximum: 255 }), lit("toolCall"), str(), str(), unknown()]),
]);
const messageSchema = obj(
  {
    key: num(),
    reset: bool(),
    ended: bool(),
    count: int({ minimum: 0 }),
    blocks: arr(blockSchema),
  },
  { open: true },
);
const toolSchema = obj(
  {
    id: str(),
    name: opt(str()),
    args: opt(unknown()),
    partial: opt(obj({ rev: num(), value: unknown() }, { open: true })),
    end: opt(obj({ result: unknown(), isError: bool() }, { open: true })),
  },
  { open: true },
);
const frameSchema = union([
  obj(
    {
      t: lit("snapshot"),
      v: lit(1),
      generation: str(),
      rootId: str(),
      sessionId: str(),
      seq: num(),
      leafId: nullableString,
      activity: activitySchema,
    },
    { open: true },
  ),
  obj({ t: lit("activity"), activity: activitySchema }, { open: true }),
  obj(
    {
      t: lit("delta"),
      settled: arr(settlementSchema),
      tools: arr(toolSchema),
      message: opt(messageSchema),
    },
    { open: true },
  ),
]);
const frameValidator = compile(frameSchema);
export interface ActivityDetail {
  readonly running: number;
  readonly provider?: string | undefined;
  readonly model?: string | undefined;
  readonly thinking?: string | undefined;
}
export interface ViewedBlock {
  type: "text" | "thinking" | "toolCall";
  text?: string;
  id?: string;
  name?: string;
  args?: unknown;
}
export interface ViewedTool {
  id: string;
  name: string;
  args?: unknown;
  partial?: unknown;
  end?: { result: unknown; isError: boolean };
}

type ChannelPhase =
  | { readonly kind: "empty" }
  | { readonly kind: "current"; readonly client: ObservationClient }
  | {
      readonly kind: "connecting";
      readonly previous: ObservationClient | undefined;
      readonly client: ObservationClient;
    };

export class ObservationChannel {
  private phase: ChannelPhase = { kind: "empty" };
  private readonly changed: () => void;
  constructor(changed: () => void) {
    this.changed = changed;
  }
  get current(): ObservationClient | undefined {
    const phase = this.phase;
    switch (phase.kind) {
      case "empty":
        return;
      case "current":
        return phase.client;
      case "connecting":
        return phase.previous;
      default: {
        const exhaustive: never = phase;
        return exhaustive;
      }
    }
  }
  get connecting(): boolean {
    return this.phase.kind === "connecting";
  }
  private activeClient(): ObservationClient | undefined {
    if (this.phase.kind === "connecting" && !this.phase.client.closed) {
      return this.phase.client;
    }
    if (this.phase.kind === "current" && this.phase.client.connected) {
      return this.phase.client;
    }
    return undefined;
  }
  isActive(target?: {
    readonly rootId: string;
    readonly sessionId: string;
    readonly token?: string | undefined;
  }): boolean {
    const active = this.activeClient();
    if (active === undefined) {
      return false;
    }
    return (
      target === undefined || active.matchesSession(target.rootId, target.sessionId, target.token)
    );
  }
  private retain(client: ObservationClient | undefined): void {
    this.phase = client === undefined ? { kind: "empty" } : { kind: "current", client };
  }
  connect(identity: ObservationIdentity): void {
    if (this.isActive(identity)) {
      return;
    }
    const previous = this.current;
    if (this.phase.kind === "connecting") {
      this.phase.client.close();
    }
    const client = new ObservationClient(identity, "detail", () => {
      const phase = this.phase;
      const pending = phase.kind === "connecting" ? phase.client : undefined;
      if (pending !== client && this.current !== client) {
        return;
      }
      if (phase.kind === "connecting" && phase.client === client) {
        if (client.connected) {
          phase.previous?.close();
          this.retain(client);
        } else if (client.closed) {
          this.retain(phase.previous);
        }
      }
      this.changed();
    });
    this.phase = { kind: "connecting", previous, client };
  }
  pause(): void {
    if (this.phase.kind === "empty") {
      return;
    }
    this.current?.close();
    if (this.phase.kind === "connecting") {
      this.phase.client.close();
    }
    this.retain(undefined);
  }
  clear(): void {
    this.pause();
  }
}

/** A selected read-only peer. Destruction closes its own socket, never native execution. */
export class ObservationClient {
  activity = "Connecting";
  activityDetail?: ActivityDetail | undefined;
  model = "";
  thinking = "";
  private phase: "connecting" | "awaiting-baseline" | "ready" | "closing" | "closed" = "connecting";
  revision = 0;
  leaf?: string | null;
  message?: { key: number; ended: boolean; blocks: ViewedBlock[] } | undefined;
  readonly tools = new Map<string, ViewedTool>();
  private readonly handovers: Array<Static<typeof settlementSchema>> = [];
  private seq = 0;
  private chars = 0;
  private readonly socket: net.Socket;
  private readonly identity: ObservationIdentity;
  private readonly changed: () => void;
  constructor(identity: ObservationIdentity, level: "activity" | "detail", changed: () => void) {
    this.identity = identity;
    this.changed = changed;
    const file = agentObservationSocketPath(identity.token);
    const directory = fs.lstatSync(path.dirname(file));
    const endpoint = fs.lstatSync(file);
    const uid = process.getuid?.();
    if (
      !directory.isDirectory() ||
      directory.uid !== uid ||
      (directory.mode & 0o777) !== 0o700 ||
      !endpoint.isSocket() ||
      endpoint.uid !== uid ||
      (endpoint.mode & 0o777) !== 0o600
    ) {
      throw new Error("Unsafe child observation endpoint.");
    }
    this.socket = net.createConnection(file);
    this.socket.on("connect", () => {
      if (this.phase !== "connecting") {
        return;
      }
      this.phase = "awaiting-baseline";
      writeFrame(this.socket, JSON.stringify({ t: "hello", v: 1, ...identity, level }));
    });
    this.socket.on(
      "data",
      createMessageReader(
        (frame) => {
          try {
            this.receive(frame);
          } catch {
            this.close();
          }
        },
        () => {
          this.close();
        },
        256 * 1024,
      ),
    );
    this.socket.on("error", () => {
      this.close();
    });
    this.socket.on("close", () => {
      this.phase = "closed";
      this.clearState();
      this.changed();
    });
  }
  get connected(): boolean {
    return this.phase === "ready";
  }
  get closed(): boolean {
    return this.phase === "closing" || this.phase === "closed";
  }
  matchesSession(rootId: string, sessionId: string, token?: string): boolean {
    return (
      this.identity.rootId === rootId &&
      this.identity.sessionId === sessionId &&
      (token === undefined || this.identity.token === token)
    );
  }
  private receive(value: unknown): void {
    if (this.closed) {
      return;
    }
    assertValid(frameValidator, value);
    if (value.t === "snapshot") {
      this.baseline(value);
    } else if (this.phase !== "ready") {
      throw new Error("Observation before baseline.");
    } else if (value.t === "delta") {
      this.delta(value);
    }
    if (value.t !== "delta") {
      this.applyActivity(value.activity);
    }
    if (value.t !== "activity") {
      this.revision++;
    }
    this.changed();
  }
  private applyActivity(activity: Static<typeof activitySchema>): void {
    this.activity = [activity.phase, ...activity.tools].join(" · ");
    this.model = activity.model ?? this.model;
    this.thinking = activity.thinking ?? this.thinking;
    this.activityDetail = {
      running: activity.running ?? activity.tools.length,
      ...(activity.provider !== undefined ? { provider: activity.provider } : {}),
      ...(activity.model !== undefined ? { model: activity.model } : {}),
      ...(activity.thinking !== undefined ? { thinking: activity.thinking } : {}),
    };
  }
  private baseline(value: Extract<Static<typeof frameSchema>, { t: "snapshot" }>): void {
    const { token, rootId, sessionId } = this.identity;
    if (value.generation !== token || value.rootId !== rootId || value.sessionId !== sessionId) {
      throw new Error("Foreign child observation.");
    }
    this.leaf = value.leafId;
    this.seq = value.seq;
    this.phase = "ready";
    this.model = "";
    this.thinking = "";
    this.clearState();
  }
  private clearState(): void {
    this.message = undefined;
    this.tools.clear();
    this.handovers.length = 0;
    this.chars = 0;
  }
  private delta(value: Extract<Static<typeof frameSchema>, { t: "delta" }>): void {
    for (const item of value.settled) {
      if (item[0] !== this.seq + 1) {
        throw new Error("Invalid handover sequence.");
      }
      this.seq = item[0];
      this.leaf = item[1];
      this.handovers.push(item);
    }
    if (this.handovers.length > 256) {
      throw new Error("Journal handover stalled.");
    }
    for (const item of value.tools) {
      const tool = this.tools.get(item.id) ?? {
        id: item.id,
        name: item.name ?? "tool",
        args: item.args,
      };
      if (item.partial) {
        tool.partial = item.partial.value;
      }
      if (item.end) {
        tool.end = item.end;
      }
      this.tools.set(item.id, tool);
    }
    if (this.tools.size > 256) {
      throw new Error("Too many live tools.");
    }
    this.assistant(value.message);
  }
  private assistant(value: Static<typeof messageSchema> | undefined): void {
    if (!value) {
      return;
    }
    if (value.reset) {
      this.message = { key: value.key, ended: false, blocks: [] };
      this.chars = 0;
    }
    const message = this.message;
    if (message?.key !== value.key) {
      throw new Error("Assistant changed without reset.");
    }
    message.ended = value.ended;
    if (value.count < message.blocks.length) {
      for (let index = value.count; index < message.blocks.length; index++) {
        this.chars -= message.blocks[index]?.text?.length ?? 0;
      }
      message.blocks.length = value.count;
    }
    for (const item of value.blocks) {
      const [index, type, first, second] = item;
      const current = message.blocks[index];
      if (type === "toolCall") {
        this.chars -= current?.text?.length ?? 0;
        message.blocks[index] = { type, id: first, name: second, args: item[4] };
      } else {
        message.blocks[index] = this.append(current, type, first, second);
      }
    }
  }
  private append(
    current: ViewedBlock | undefined,
    type: "text" | "thinking",
    offset: number,
    text: string,
  ): ViewedBlock {
    const previous = offset === 0 ? "" : current?.text;
    if (previous === undefined || previous.length !== offset) {
      throw new Error("Assistant append gap.");
    }
    if (offset === 0) {
      this.chars -= current?.text?.length ?? 0;
    }
    this.chars += text.length;
    if (this.chars > 1024 * 1024) {
      throw new Error("Live content awaits journal publication.");
    }
    return { type, text: previous + text };
  }
  /** Retire live state only after its exact journal entries have been indexed. */
  settle(has: (entry: string) => boolean): boolean {
    while (this.handovers.length > 0 && has(this.handovers[0]?.[1] ?? "")) {
      const item = this.handovers.shift();
      if (item) {
        this.retire(item[2], item[3]);
      }
    }
    return (
      this.handovers.length === 0 &&
      (this.leaf === undefined || this.leaf === null || has(this.leaf))
    );
  }
  private retire(key: number | null, tool: string | null): void {
    if (key !== null && this.message?.key === key) {
      this.message = undefined;
      this.chars = 0;
    }
    if (tool === null) {
      return;
    }
    for (const id of this.tools.keys()) {
      if (id === tool || id.startsWith(`${tool}/`)) {
        this.tools.delete(id);
      }
    }
  }
  close(): void {
    if (!this.closed) {
      this.phase = "closing";
      this.clearState();
      this.socket.destroy();
    }
  }
}
