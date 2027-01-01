import { createHash } from "node:crypto";
import type { TUI } from "@earendil-works/pi-tui";
import { recordAt, errorMessage, type UnknownRecord } from "../shared/unknown.ts";
import { ConversationJournal, plainText, type ConversationPage } from "./journal-tail.ts";
import type { NativeRecord } from "../shared/native-journal.ts";
import {
  Activity,
  onlyToolCalls,
  savedToolActivity,
  toolActivityName,
  unreturnedToolActivity,
  type ActivityDisclosure,
} from "./observe-activity.ts";
import type { ObservationClient, ViewedTool } from "./observe-client.ts";
import { Card, type CardOptions } from "./observe-card.ts";
import { actionHints, actionText, Container, Text, TruncatedText } from "./observe-layout.ts";
import { sameTranscriptEnd, type ObserverTheme, type TranscriptEnd } from "./observe-model.ts";

export interface EntryAnchor {
  id: string;
  offset: number;
  end?: boolean;
}

interface PageRequest {
  requested: number;
  navigation?: -1 | 1;
}

type TranscriptChange =
  | { kind: "history"; direction: -1 | 1 }
  | { kind: "content"; id: string; direction: -1 | 1 }
  | { kind: "disclosure"; id: string }
  | { kind: "pending" };

interface Hydration {
  entry: NativeRecord;
  card: Card;
  request: PageRequest;
  controller: AbortController;
}

type HydrationPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "reading"; readonly job: Hydration };
/** The mounted page window: following live activity, or frozen above a named entry. */
type Window = { readonly kind: "live" } | { readonly kind: "history"; readonly before: string };

const WINDOW_ENTRIES = 24;
const objectSignatures = new WeakMap<object, string>();

function valueSignature(value: unknown): string {
  const object = typeof value === "object" && value !== null ? value : undefined;
  const cached = object === undefined ? undefined : objectSignatures.get(object);
  if (cached !== undefined) {
    return cached;
  }
  const signature =
    value === undefined ? "" : createHash("sha256").update(JSON.stringify(value)).digest("base64");
  if (object !== undefined) {
    objectSignatures.set(object, signature);
  }
  return signature;
}

function activeClient(client: ObservationClient | undefined): ObservationClient | undefined {
  return client?.connected === true ? client : undefined;
}

function activityOrigin(card: Card): object {
  return card.activity?.origin ?? card;
}

function liveSignature(client?: ObservationClient): string {
  const active = activeClient(client);
  if (active === undefined) {
    return "";
  }
  const msg = active.message;
  const msgPart =
    msg !== undefined
      ? `${msg.key}:${msg.ended ? 1 : 0}:${msg.blocks
          .map((block) =>
            block.type === "toolCall"
              ? `c:${block.id ?? ""}:${block.name ?? ""}:${valueSignature(block.args)}`
              : `${block.type}:${block.text?.length ?? 0}`,
          )
          .join(",")}`
      : "";
  const toolsPart = [...active.tools.values()]
    .map((tool) => `${tool.id}:${valueSignature(tool.partial)}:${valueSignature(tool.end)}`)
    .join(",");
  return msgPart.length > 0 || toolsPart.length > 0 ? `${msgPart}|${toolsPart}` : "";
}

/** One mounted conversation page. Frozen cards are never mutated while the reader is above live. */
export class ObserverTranscript extends Container {
  private readonly file: string;
  private readonly sessionId: string;
  private backingJournal?: ConversationJournal | undefined;
  private readonly readEnd: (() => TranscriptEnd | undefined) | undefined;
  private transcriptEnd?: TranscriptEnd | undefined;
  private historicalLeaf?: string | null | undefined;
  readonly positions: Array<{ id: string; start: number; end: number }> = [];
  private readonly loadingRow = new TruncatedText("Loading published content…");
  private readonly cards = new Map<string, Card>();
  private readonly pages = new Map<string, PageRequest>();
  private readonly expanded = new Set<string>();
  private window: Window = { kind: "live" };
  private start = 0;
  private stop = 0;
  private entries: NativeRecord[] = [];
  private syncedRecords = 0;
  private coverage?: { leaf: string; index: number } | undefined;
  private syncedLive = "";
  private selected?: string | undefined;
  private cursor?: string | undefined;
  private mounted: Card[] = [];
  private activities = new Map<Card, Activity>();
  // Overlapping pages share one disclosure choice through their journal call previews.
  private readonly activityDisclosures = new WeakMap<object, ActivityDisclosure>();
  private nextActivity = 0;
  private readonly compactTheme: ObserverTheme | undefined;
  waiting = false;
  private revision = "";
  private client?: ObservationClient | undefined;
  private readonly display: CardOptions;
  private readonly changed: (event: TranscriptChange) => void;
  private readonly loaded: () => void;
  private paused = false;
  private hydration: HydrationPhase = { kind: "idle" };
  private readonly jobs = new Map<string, Hydration>();
  version = 0;
  constructor(options: {
    file: string;
    sessionId: string;
    cwd: string;
    tui: TUI;
    hideThinking: boolean;
    compactTheme?: ObserverTheme | undefined;
    changed: (event: TranscriptChange) => void;
    loaded: () => void;
    readEnd?: (() => TranscriptEnd | undefined) | undefined;
  }) {
    super();
    this.file = options.file;
    this.sessionId = options.sessionId;
    this.readEnd = options.readEnd;
    this.display = { tui: options.tui, cwd: options.cwd, hideThinking: options.hideThinking };
    this.compactTheme = options.compactTheme;
    this.changed = options.changed;
    this.loaded = options.loaded;
  }
  get journal(): ConversationJournal {
    this.backingJournal ??= new ConversationJournal(this.file, this.sessionId, this.readEnd?.());
    return this.backingJournal;
  }
  get indexed(): boolean {
    return this.journal.native.indexed || this.anchored;
  }
  private get anchored(): boolean {
    const entryId = this.readEnd?.()?.entryId;
    return entryId !== undefined && this.journal.native.byId.has(entryId);
  }
  get scopeChanged(): boolean {
    return !sameTranscriptEnd(this.readEnd?.(), this.transcriptEnd);
  }
  hasNewerActivity(client?: ObservationClient): boolean {
    if (this.backingJournal === undefined) {
      return false;
    }
    if (this.transcriptEnd !== undefined) {
      return this.backingJournal.historicalLeaf(this.transcriptEnd) !== this.historicalLeaf;
    }
    const native = this.backingJournal.native;
    if (native.records.length > this.syncedRecords) {
      return true;
    }
    if (client === undefined || !client.connected) {
      return false;
    }
    if (typeof client.leaf === "string" && !native.byId.has(client.leaf)) {
      return true;
    }
    const live = liveSignature(client);
    return live.length > 0 && live !== this.syncedLive;
  }
  observe(client?: ObservationClient): void {
    const end = this.readEnd?.();
    const active = end === undefined ? activeClient(client) : undefined;
    const native = this.journal.native;
    native.limitTo(end?.entryId === undefined ? end?.prefix : undefined);
    // An exact historical receipt needs no indexing of later attempts. Keep the
    // generation check even when new bytes cannot affect this view.
    native.refresh(this.anchored ? 0 : undefined);
    this.waiting = !this.indexed;
    if (active && !active.settle((id) => native.byId.has(id))) {
      this.waiting = true;
    }
  }
  sync(client?: ObservationClient): boolean {
    const end = this.readEnd?.();
    const active = end === undefined ? activeClient(client) : undefined;
    this.observe(active);
    const historicalLeaf = end === undefined ? undefined : this.journal.historicalLeaf(end);
    const leaf = end === undefined ? active?.leaf : historicalLeaf;
    const anchor = this.window.kind === "history" ? this.window.before : "";
    const revision =
      end === undefined
        ? `${this.journal.native.records.length}:${active?.revision ?? -1}:${anchor}`
        : `historical:${historicalLeaf ?? ""}:${anchor}`;
    this.transcriptEnd = end;
    this.historicalLeaf = historicalLeaf;
    if (revision === this.revision && active === this.client) {
      return false;
    }
    this.revision = revision;
    this.client = active;
    const entries = this.journal.entries(leaf);
    this.entries = entries;
    this.syncedRecords = end === undefined ? this.recordCoverage(leaf) : 0;
    this.syncedLive = liveSignature(active);
    const stop = this.boundary(entries);
    const start = Math.max(0, stop - WINDOW_ENTRIES);
    this.start = start;
    this.stop = stop;
    this.mount(active);
    return true;
  }
  private recordCoverage(leaf: string | null | undefined): number {
    const { records, byId } = this.journal.native;
    if (leaf === undefined) {
      return records.length;
    }
    if (leaf === null) {
      return Math.min(1, records.length);
    }
    if (!byId.has(leaf)) {
      return records.length;
    }
    const cached = this.coverage;
    if (cached?.leaf === leaf && records[cached.index]?.value.id === leaf) {
      return cached.index + 1;
    }
    const index = records.findLastIndex((record) => record.value.id === leaf);
    this.coverage = { leaf, index };
    return index < 0 ? records.length : index + 1;
  }
  private mount(client?: ObservationClient, preservedLive: readonly Card[] = []): void {
    const selected = this.entries.slice(this.start, this.stop);
    const unreturned = this.compactTheme ? this.journal.unreturnedBatch(this.entries) : undefined;
    const mounted: Card[] = [];
    for (const entry of selected.toReversed()) {
      if (unreturned?.entry === entry) {
        mounted.push(...this.unreturnedCards(entry, unreturned.calls, client, preservedLive));
      }
      if (!this.compactTheme || !onlyToolCalls(entry)) {
        mounted.push(this.card(entry, this.window.kind === "live" && entry === selected.at(-1)));
      }
    }
    this.mounted = mounted.reverse();
    if (this.window.kind === "live") {
      if (client !== undefined) {
        this.live(client);
      } else {
        this.mounted.push(...preservedLive);
      }
    }
    this.project();
    this.evict();
  }
  private unreturnedCards(
    entry: NativeRecord,
    calls: ReadonlyMap<string, UnknownRecord>,
    client: ObservationClient | undefined,
    preservedLive: readonly Card[],
  ): Card[] {
    const cards: Card[] = [];
    const preserved = new Set(preservedLive.map((card) => card.id));
    const previous = this.entries[this.entries.lastIndexOf(entry) - 1] ?? null;
    for (const [callId, call] of calls) {
      if (this.window.kind === "live") {
        const liveId = `tool:${callId}`;
        const live = this.cards.get(liveId);
        if (live !== undefined && live.activity?.preparingAfter === previous) {
          const disclosure = this.activityDisclosures.get(live);
          if (disclosure !== undefined && !this.activityDisclosures.has(call)) {
            this.activityDisclosures.set(call, disclosure);
          }
        }
        if (client?.tools.has(callId) === true || preserved.has(liveId)) {
          continue;
        }
      }
      const id = `unreturned:${entry.value.id}:${callId}`;
      let card = this.cards.get(id);
      if (!card) {
        card = this.newCard(id, entry.value.id);
        card.activity = unreturnedToolActivity(call);
        this.cards.set(id, card);
      }
      cards.push(card);
    }
    return cards.reverse();
  }
  private project(): void {
    this.clear();
    if (this.start > 0) {
      this.historyRow("↑ Load earlier activity", -1);
    }
    if (!this.compactTheme) {
      this.children.push(...this.mounted);
    } else {
      this.groupTools(this.compactTheme);
    }
    if (this.window.kind === "history") {
      this.historyRow("↓ Load later activity", 1);
    }
    this.showLoading();
    if (this.compactTheme) {
      const visible = new Set(this.children);
      for (const card of this.mounted.toReversed()) {
        if (card.activity) {
          if (visible.has(card) && card.expanded) {
            this.loadExpandedTool(card);
          } else {
            this.cancelRead(card);
          }
        }
      }
    }
  }
  private groupTools(theme: ObserverTheme): void {
    const groups = new Map<Card, Activity>();
    const claimed = new Set<Activity>();
    let tools: Card[] = [];
    const flush = () => {
      if (tools.length === 0) {
        return;
      }
      let prior: Activity | undefined;
      for (const card of tools) {
        const group = this.activities.get(card);
        if (group !== undefined && !claimed.has(group)) {
          prior = group;
          break;
        }
      }
      const group =
        prior ??
        new Activity(`activity:${++this.nextActivity}`, theme, () => this.toggleActivity(group));
      for (const card of tools) {
        group.disclosure ??= this.activityDisclosures.get(activityOrigin(card));
      }
      claimed.add(group);
      group.members = tools;
      for (const card of tools) {
        groups.set(card, group);
        if (group.disclosure !== undefined) {
          this.activityDisclosures.set(activityOrigin(card), group.disclosure);
        }
      }
      this.addChild(group);
      if (group.expanded) {
        this.children.push(...tools);
      }
      tools = [];
    };
    for (const card of this.mounted) {
      if (card.activity) {
        tools.push(card);
      } else {
        flush();
        this.addChild(card);
      }
    }
    flush();
    this.activities = groups;
  }
  private toggleActivity(group: Activity): void {
    this.disclose(group.id);
    group.disclosure ??= { expanded: true };
    group.disclosure.expanded = !group.disclosure.expanded;
    this.project();
    this.version++;
  }
  private loadExpandedTool(card: Card): void {
    const entry = this.journal.native.byId.get(card.id);
    if (entry && !card.ready) {
      this.load(entry, card, this.pages.get(card.id) ?? { requested: 0 });
    }
  }
  private cancelRead(card: Card): void {
    this.jobs.get(card.id)?.controller.abort();
    this.jobs.delete(card.id);
  }
  private disclose(id: string): void {
    this.cursor = id;
    this.changed({ kind: "disclosure", id });
  }
  private newCard(id: string, sourceId?: string): Card {
    return new Card(
      id,
      this.compactTheme && {
        theme: this.compactTheme,
        toggle: (card) => {
          this.disclose(card.id);
          card.setExpanded(!card.expanded);
          if (card.expanded) {
            this.loadExpandedTool(card);
          } else {
            this.cancelRead(card);
          }
          this.showLoading();
          this.version++;
        },
      },
      sourceId,
    );
  }
  private updateLiveThinking(hide: boolean, includeLive: boolean): Card[] {
    const preservedLive: Card[] = [];
    for (const card of this.mounted) {
      if (card.id.startsWith("live:") || card.id.startsWith("tool:")) {
        card.setHideThinking(hide);
        if (!includeLive) {
          preservedLive.push(card);
        }
      }
    }
    for (const [id, card] of this.cards) {
      if (!id.startsWith("live:") && !id.startsWith("tool:") && !card.activity) {
        this.cards.delete(id);
      }
    }
    return preservedLive;
  }
  setHideThinking(hide: boolean, includeLive = true): void {
    if (this.display.hideThinking === hide) {
      return;
    }
    this.display.hideThinking = hide;
    if (this.hydration.kind === "reading") {
      this.hydration.job.controller.abort();
    }
    this.jobs.clear();
    for (const [id, request] of this.pages) {
      this.pages.set(id, { requested: request.requested });
    }
    const preservedLive = this.updateLiveThinking(hide, includeLive);
    this.mount(includeLive ? this.client : undefined, preservedLive);
    this.version++;
  }
  get firstLoading(): Card | undefined {
    return this.children.find(
      (child): child is Card =>
        child instanceof Card && child.loading && (!child.activity || child.expanded),
    );
  }
  private showLoading(): void {
    this.removeChild(this.loadingRow);
    const next = this.firstLoading;
    if (next !== undefined) {
      this.children.splice(this.children.indexOf(next), 0, this.loadingRow);
    }
  }
  pause(): void {
    this.paused = true;
    this.client = undefined;
    if (this.hydration.kind === "reading") {
      this.hydration.job.controller.abort();
    }
    this.jobs.clear();
  }
  resume(client?: ObservationClient): boolean {
    if (!this.paused) {
      return false;
    }
    this.paused = false;
    const active = activeClient(client);
    this.revision = "";
    this.client = active;
    this.observe(active);
    // Match sync(): fill earlier history from the overlap back, without gaps.
    for (const card of this.children.toReversed()) {
      if (!(card instanceof Card) || (card.activity && !card.expanded)) {
        continue;
      }
      const entry = this.journal.native.byId.get(card.id);
      const request = this.pages.get(card.id) ?? { requested: 0 };
      if (entry && (!card.ready || request.requested !== card.page)) {
        this.load(entry, card, request);
      }
    }
    return true;
  }
  private card(entry: NativeRecord, latest: boolean): Card {
    const id = entry.value.id;
    let card = this.cards.get(id);
    if (!card) {
      const message = recordAt(entry.value, "message");
      const call = message?.["toolCallId"];
      const live = typeof call === "string" ? `tool:${call}` : "";
      card = this.cards.get(live) ?? this.newCard(id);
      this.cards.delete(live);
      this.expanded.delete(live);
      if (this.cursor === live) {
        this.cursor = id;
      }
      card.id = id;
      card.expanded ||= this.expanded.has(id);
      card.activity = this.compactTheme ? savedToolActivity(entry, this.journal) : undefined;
      this.cards.set(id, card);
      // An exact empty string is complete even in the bounded metadata preview.
      if (message?.["role"] === "system" && message["content"] === "") {
        card.publish({ message, page: 0, pages: 1 }, undefined, this.display);
        this.pages.set(id, { requested: 0 });
      }
    }
    if (!card.ready) {
      const request = this.pages.get(id) ?? { requested: latest ? -1 : 0 };
      this.pages.set(id, request);
      if (!card.activity) {
        this.load(entry, card, request);
      }
    }
    return card;
  }
  private current(job: Hydration): boolean {
    const { card, controller } = job;
    return (
      !controller.signal.aborted &&
      this.cards.get(card.id) === card &&
      this.jobs.get(card.id) === job
    );
  }
  private load(entry: NativeRecord, card: Card, request: PageRequest): void {
    const active = this.jobs.get(card.id)?.request;
    if (
      this.paused ||
      (active?.requested === request.requested && active.navigation === request.navigation)
    ) {
      return;
    }
    this.pages.set(card.id, request);
    if (this.hydration.kind === "reading" && this.hydration.job.card === card) {
      if (this.jobs.get(card.id) === this.hydration.job) {
        this.jobs.delete(card.id);
      }
      this.hydration.job.controller.abort();
    }
    this.jobs.set(card.id, { entry, card, request, controller: new AbortController() });
    this.drain();
  }
  private drain(): void {
    const job = this.jobs.values().next().value;
    if (this.hydration.kind === "reading" || this.paused || !job) {
      return;
    }
    const { card } = job;
    this.hydration = { kind: "reading", job };
    void this.hydrate(job)
      .catch((error: unknown) => {
        if (!this.current(job)) {
          return;
        }
        card.unavailable(plainText(errorMessage(error)));
        this.settled(card);
      })
      .finally(() => {
        if (this.jobs.get(card.id) === job) {
          this.jobs.delete(card.id);
        }
        this.hydration = { kind: "idle" };
        this.drain();
      });
  }
  private async hydrate(job: Hydration): Promise<void> {
    if (!this.current(job)) {
      return;
    }
    const { entry, card, request, controller } = job;
    const options = { signal: controller.signal, hideThinking: this.display.hideThinking };
    const toolCallId = recordAt(entry.value, "message")?.["toolCallId"];
    const [firstPage, call] = await Promise.all([
      this.journal.page(entry, Math.max(0, request.requested), options),
      typeof toolCallId === "string" && card.needsCallArgs
        ? this.journal.call(toolCallId, card.id, controller.signal)
        : undefined,
    ]);
    const targetPage =
      request.requested < 0
        ? firstPage.pages - 1
        : Math.min(request.requested, firstPage.pages - 1);
    const page =
      targetPage !== firstPage.page
        ? await this.journal.page(entry, targetPage, options)
        : firstPage;
    if (!this.current(job)) {
      return;
    }
    this.durable(card.id, page, call?.["arguments"]);
    this.pages.set(card.id, { requested: page.page });
    this.settled(card, request.navigation);
  }
  private settled(card: Card, navigation?: -1 | 1): void {
    this.jobs.delete(card.id);
    this.showLoading();
    this.version++;
    if (navigation === undefined) {
      this.loaded();
    } else {
      this.changed({ kind: "content", id: card.id, direction: navigation });
    }
  }
  private evict(): void {
    const mounted = new Set(this.mounted.map((card) => card.id));
    for (const id of this.cards.keys()) {
      if (!mounted.has(id)) {
        this.cards.delete(id);
        this.jobs.delete(id);
      }
    }
    if (this.hydration.kind === "reading" && !mounted.has(this.hydration.job.card.id)) {
      this.hydration.job.controller.abort();
    }
    for (const choices of [this.pages, this.expanded]) {
      for (const id of choices.keys()) {
        if (choices.size > 48 && !mounted.has(id)) {
          choices.delete(id);
        }
      }
    }
  }
  private durable(id: string, page: ConversationPage, args: unknown): void {
    const card = this.cards.get(id);
    if (!card) {
      return;
    }
    card.publish(page, args, this.display);
    if (page.pages > 1) {
      card.footer.addChild(new Text(`Content page ${page.page + 1}/${page.pages}`, 0, 0));
      card.footer.addChild(
        actionHints(
          ([-1, 1] as const).map((direction) => ({
            text: direction < 0 ? "Previous page" : "Next page",
            action: () => {
              this.changePage(id, direction);
            },
          })),
        ),
      );
    }
    card.invalidate();
  }
  private changePage(id: string, direction: -1 | 1): boolean {
    const card = this.cards.get(id);
    const entry = this.journal.native.byId.get(id);
    if (!card || !entry) {
      return false;
    }
    const page = Math.max(0, Math.min(card.pages - 1, card.page + direction));
    if (page === card.page) {
      return false;
    }
    const request = { requested: page, navigation: direction };
    this.pages.set(id, request);
    this.changed({ kind: "pending" });
    this.load(entry, card, request);
    return true;
  }
  contentPage(line: number, height: number, direction: -1 | 1): boolean {
    const positions = direction < 0 ? this.positions.toReversed() : this.positions;
    return positions.some((item) => {
      const visible = item.end > line && item.start < line + height;
      const boundary = direction < 0 ? line <= item.start : line + height >= item.end;
      return visible && boundary && this.changePage(item.id, direction);
    });
  }
  private live(client: ObservationClient): void {
    const message = client.message;
    if (
      message &&
      (!this.compactTheme ||
        message.blocks.some((block) => block.type !== "toolCall") ||
        (!message.ended &&
          client.tools.size === 0 &&
          !message.blocks.some((block) => block.id !== undefined)))
    ) {
      const id = `live:${message.key}`;
      let card = this.cards.get(id);
      if (!card) {
        card = this.newCard(id);
        this.cards.set(id, card);
      }
      card.stream(message, this.display.hideThinking);
      this.mounted.push(card);
    }
    const streamed = this.pendingCalls(client);
    for (const value of client.tools.values()) {
      if (!streamed.has(value.id)) {
        this.liveTool(value);
      }
    }
  }
  private pendingCalls(client: ObservationClient): Set<string> {
    const streamed = new Set<string>();
    for (const block of client.message?.blocks.filter(Boolean) ?? []) {
      if (
        block.type === "toolCall" &&
        block.id !== undefined &&
        block.name !== undefined &&
        !streamed.has(block.id)
      ) {
        const running = client.tools.get(block.id);
        if (!this.compactTheme && running) {
          continue;
        }
        this.liveTool(running ?? { id: block.id, name: block.name, args: block.args }, !running);
        streamed.add(block.id);
      }
    }
    return streamed;
  }
  private liveTool(value: ViewedTool, preparing = false): void {
    const id = `tool:${value.id}`;
    let card = this.cards.get(id);
    if (!card) {
      card = this.newCard(id);
      card.expanded = this.expanded.has(id);
      this.cards.set(id, card);
    }
    if (this.compactTheme) {
      const complete = value.end?.isError === true ? "failed" : "saving";
      const origin = this.journal.unreturnedBatch(this.entries)?.calls.get(value.id);
      card.activity = {
        name: toolActivityName(value.name),
        status: value.end === undefined ? "running" : complete,
        origin,
        preparingAfter:
          preparing && origin === undefined ? (this.entries.at(-1) ?? null) : undefined,
      };
    }
    card.updateTool(value, this.display, preparing);
    this.mounted.push(card);
  }
  private boundary(entries: NativeRecord[]): number {
    if (this.window.kind === "live") {
      return entries.length;
    }
    const before = this.window.before;
    const found = entries.findIndex((entry) => entry.value.id === before);
    if (found < 0) {
      this.window = { kind: "live" };
      return entries.length;
    }
    return found;
  }
  private historyRow(label: string, direction: -1 | 1): void {
    this.addChild(
      actionText(label, () => {
        this.changed({ kind: "history", direction });
      }),
    );
  }
  history(direction: -1 | 1): string | undefined {
    if ((direction < 0 && this.start === 0) || (direction > 0 && this.window.kind === "live")) {
      return;
    }
    const anchor =
      direction < 0
        ? this.mounted.at(0)
        : this.mounted.findLast((card) => this.journal.native.byId.has(card.entryId));
    const stop = this.pageBoundary(direction, anchor);
    const before = this.entries[stop]?.value.id;
    this.window = before === undefined ? { kind: "live" } : { kind: "history", before };
    this.stop = this.boundary(this.entries);
    this.start = Math.max(0, this.stop - WINDOW_ENTRIES);
    this.revision = "";
    this.mount(undefined);
    this.version++;
    return anchor?.id;
  }
  private pageBoundary(direction: -1 | 1, anchor: Card | undefined): number {
    if (!this.compactTheme || !anchor) {
      return direction < 0 ? this.start + 1 : this.stop + WINDOW_ENTRIES - 1;
    }
    // A tool-call-only record may occupy either edge of the mounted page without
    // having a row. Start from the visible overlap, and always advance the window.
    const offset = this.entries
      .slice(this.start, this.stop)
      .findIndex((entry) => entry.value.id === anchor.entryId);
    return direction < 0
      ? Math.min(this.stop - 1, this.start + Math.max(0, offset) + 1)
      : Math.max(this.stop + 1, this.start + offset + WINDOW_ENTRIES);
  }
  latest(): void {
    this.window = { kind: "live" };
    this.revision = "";
    const entry = this.entries.at(-1);
    if (!entry) {
      return;
    }
    const card = this.cards.get(entry.value.id);
    if (card?.ready === true && card.page === card.pages - 1) {
      return;
    }
    const request = { requested: -1 };
    this.pages.set(entry.value.id, request);
    if (
      card &&
      (!card.activity || (card.expanded && this.activities.get(card)?.expanded === true))
    ) {
      this.load(entry, card, request);
    }
  }
  private targets(line: number, height: number) {
    return this.positions.filter(({ id, start, end }) => {
      const card = this.cards.get(id);
      return (
        end > line &&
        start < line + height &&
        (id.startsWith("activity:") || card?.toggleable === true)
      );
    });
  }
  moveSelection(direction: number, line: number, height: number): void {
    if (!this.compactTheme) {
      return;
    }
    const targets = this.targets(line, height);
    const current = targets.findIndex((item) => item.id === (this.cursor ?? this.selected));
    const next = targets[current + Math.sign(direction)];
    if (next) {
      this.cursor = next.id;
    }
  }
  select(line: number, height: number): boolean {
    const targets = this.targets(line, height);
    const focused = targets.find((item) => item.id === this.cursor);
    this.cursor = focused?.id;
    const position = focused ?? targets[0];
    this.selected = position?.id;
    let changed = false;
    for (const card of this.mounted) {
      const selected = card.id === this.selected;
      if (card.selected !== selected) {
        card.selected = selected;
        card.invalidate();
        changed = true;
      }
    }
    for (const child of this.children) {
      if (child instanceof Activity && child.selected !== (child.id === this.selected)) {
        child.selected = child.id === this.selected;
        changed = true;
      }
    }
    return changed;
  }
  toggle(): void {
    const target = this.cursor ?? this.selected;
    const group = this.children.find((child) => child instanceof Activity && child.id === target);
    if (group instanceof Activity) {
      this.toggleActivity(group);
    } else {
      this.cards.get(target ?? "")?.toggle();
    }
  }
  anchor(line: number): EntryAnchor | undefined {
    const position = this.positions.find((item) => item.start <= line && line < item.end);
    return (
      position && {
        id: position.id,
        offset: line - position.start,
      }
    );
  }
  line(anchor: EntryAnchor): number {
    const card = this.cards.get(anchor.id);
    const owner = card && this.activities.get(card);
    const position =
      this.positions.find((item) => item.id === anchor.id) ??
      this.positions.find((item) => item.id === owner?.id);
    if (position === undefined) {
      return anchor.offset;
    }
    const height = Math.max(0, position.end - position.start);
    const offset =
      anchor.offset < 0 ? anchor.offset : Math.min(anchor.offset, Math.max(0, height - 1));
    return (anchor.end === true ? position.end : position.start) + offset;
  }
  override render(width: number): readonly string[] {
    this.positions.length = 0;
    let start = 0;
    for (const child of this.children) {
      const height = child.render(width).length;
      if (child instanceof Card || child instanceof Activity) {
        this.positions.push({ id: child.id, start, end: start + height });
        if (child instanceof Card && (!child.loading || child.activity)) {
          if (child.expanded) {
            this.expanded.add(child.id);
          } else {
            this.expanded.delete(child.id);
          }
        }
      }
      start += height;
    }
    return super.render(width);
  }
}
