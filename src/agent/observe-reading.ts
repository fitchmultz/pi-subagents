import type { TUI } from "@earendil-works/pi-tui";
import type { ObservationClient, Watch } from "./observe-client.ts";
import type { CompactTimeline } from "./observe-activity.ts";
import { ObserverTranscript, type EntryAnchor } from "./observe-transcript.ts";
import { ScrollView } from "./observe-layout.ts";
import { breakpointOf, type ObserverTheme, type TranscriptEnd } from "./observe-model.ts";

type ReadPosition =
  | { readonly kind: "following" }
  | { readonly kind: "frozen"; pending: boolean; destination: EntryAnchor | undefined };
type ViewAnchor = EntryAnchor | { readonly row: number };

export class Reading {
  readonly watch: Watch;
  readonly transcript: ObserverTranscript;
  readonly scroll: InstanceType<typeof ScrollView>;
  private position: ReadPosition = { kind: "following" };
  width = 0;
  private readonly changed: (kind: "history" | "content" | "disclosure") => void;
  constructor(
    watch: Watch,
    options: {
      tui: TUI;
      theme: ObserverTheme;
      hideThinking: boolean;
      compactTimeline?: CompactTimeline | undefined;
      initiallyPaused?: boolean | undefined;
      width?: number | undefined;
      changed: (kind: "history" | "content" | "disclosure") => void;
      loaded: () => void;
      readEnd?: (() => TranscriptEnd | undefined) | undefined;
    },
  ) {
    this.watch = watch;
    this.changed = options.changed;
    if (options.width !== undefined && options.width > 0) {
      this.width = options.width;
    }
    const { sessionFile: file, sessionId, cwd } = watch.launch;
    this.transcript = new ObserverTranscript({
      ...options,
      file,
      sessionId,
      cwd,
      compact: { mode: options.compactTimeline ?? true, theme: options.theme },
      readEnd: options.readEnd ?? (() => watch.transcriptEnd),
      changed: (event) => {
        this.freeze();
        if (event.kind === "disclosure") {
          const anchor = this.anchor();
          if (anchor && "id" in anchor) {
            this.navigate(anchor);
          }
          this.changed("disclosure");
          return;
        }
        if (event.kind === "history") {
          this.history(event.direction);
          return;
        }
        if (event.kind === "content") {
          this.navigate({ id: event.id, offset: 0, end: event.direction === -1 });
        }
        this.changed("content");
      },
    });
    if (options.initiallyPaused === true) {
      this.transcript.pause();
    } else {
      this.transcript.sync();
    }
    this.scroll = new ScrollView(this.transcript, {
      follow: "end",
      primary: false,
      overscroll: "contain",
      scrollbar: "always",
      scrollbarTrackStyle: (text) => options.theme.fg("dim", text),
      scrollbarThumbStyle: (text) => options.theme.fg("muted", text),
    });
  }
  get following(): boolean {
    return this.position.kind === "following";
  }
  get pending(): boolean {
    return this.position.kind === "frozen" && this.position.pending;
  }
  private freeze(): void {
    if (this.position.kind === "following") {
      this.position = { kind: "frozen", pending: false, destination: undefined };
    }
  }
  private freezeAndClear(): void {
    this.position = { kind: "frozen", pending: this.pending, destination: undefined };
  }
  private navigate(destination: EntryAnchor): void {
    this.position = { kind: "frozen", pending: this.pending, destination };
  }
  setHideThinking(hide: boolean): void {
    const anchor = this.anchor();
    this.transcript.setHideThinking(hide, this.following);
    if (this.position.kind === "following") {
      this.scroll.scrollToEnd();
      return;
    }
    if (anchor === undefined) {
      return;
    }
    if ("row" in anchor) {
      this.scroll.scrollTo(anchor.row, { disableFollow: true });
    } else {
      this.navigate(anchor);
    }
  }
  observeScroll(): boolean {
    if (this.following && !this.scroll.isFollowingEnd) {
      this.freeze();
      return true;
    }
    return false;
  }
  resume(client?: ObservationClient): boolean {
    if (!this.transcript.resume(client)) {
      return false;
    }
    if (this.following || this.transcript.scopeChanged) {
      this.transcript.sync(client);
      if (this.following) {
        this.scroll.scrollToEnd();
      }
      return true;
    }
    this.transcript.observe(client);
    if (this.transcript.hasNewerActivity(client)) {
      this.markPending();
    }
    return true;
  }
  syncClient(client: ObservationClient | undefined): boolean {
    this.observeScroll();
    if (!this.following) {
      if (this.transcript.scopeChanged) {
        return this.transcript.sync(client);
      }
      this.transcript.observe(client);
      if (this.transcript.hasNewerActivity(client)) {
        this.markPending();
      }
      return false;
    }
    const applied = this.transcript.sync(client);
    this.scroll.scrollToEnd();
    return applied;
  }
  markPending(): void {
    if (this.position.kind === "frozen") {
      this.position.pending = true;
    }
  }
  follow(): void {
    this.position = { kind: "following" };
    this.scroll.scrollToEnd();
    this.transcript.latest();
  }
  anchor(): ViewAnchor | undefined {
    if (this.position.kind === "following") {
      return;
    }
    const { destination } = this.position;
    const { scrollTop } = this.scroll;
    // A backward landing only waits at the top. Keyboard or mouse movement takes precedence.
    if (destination && (destination.offset >= 0 || scrollTop === 0)) {
      return destination;
    }
    return this.transcript.anchor(scrollTop) ?? { row: scrollTop };
  }
  resize(width: number): boolean {
    const changed = breakpointOf(this.width) !== breakpointOf(width);
    this.width = width;
    return changed;
  }
  reveal(anchor: ViewAnchor): boolean {
    const { scrollTop, isFollowingEnd } = this.scroll;
    const top =
      "row" in anchor
        ? anchor.row
        : this.transcript.line(anchor) - (anchor.end === true ? this.scroll.viewportHeight : 0);
    // Keep the overlap as the destination until enough earlier rows exist for a full page.
    const waiting =
      !("row" in anchor) &&
      anchor.offset < 0 &&
      this.transcript.firstLoading !== undefined &&
      !this.transcript.anchor(top);
    this.scroll.scrollTo(waiting ? 0 : top, { disableFollow: true });
    if (!waiting && this.position.kind === "frozen" && this.transcript.firstLoading === undefined) {
      this.position.destination = undefined;
    }
    return this.scroll.scrollTop !== scrollTop || this.scroll.isFollowingEnd !== isFollowingEnd;
  }
  scrollToTop(): void {
    this.freezeAndClear();
    this.scroll.scrollTo(0, { disableFollow: true });
  }
  scrollBy(lines: number): void {
    const remaining = this.scroll.scrollBy(lines);
    if (remaining === lines) {
      this.transcript.moveSelection(lines, this.scroll.scrollTop, this.scroll.viewportHeight);
    }
    if (this.following && remaining === lines) {
      return;
    }
    this.freezeAndClear();
    this.scroll.scrollTo(this.scroll.scrollTop, { disableFollow: true });
  }
  page(direction: -1 | 1): void {
    if (direction < 0) {
      this.freezeAndClear();
    }
    const height = Math.max(1, this.scroll.viewportHeight);
    if (this.transcript.contentPage(this.scroll.scrollTop, height, direction)) {
      return;
    }
    // A history row keeps a full scroll above line zero; use the actual scroll result.
    const remaining = this.scroll.scrollBy(direction * height);
    if (
      direction === 1 &&
      (!this.following || !this.scroll.isFollowingEnd || remaining !== height)
    ) {
      this.freezeAndClear();
    }
    if (remaining === 0) {
      return;
    }
    this.history(direction);
  }
  private history(direction: -1 | 1): void {
    const id = this.transcript.history(direction);
    if (id !== undefined) {
      this.navigate({
        id,
        offset: direction < 0 ? -Math.max(1, this.scroll.viewportHeight) : 1,
      });
      this.changed("history");
    }
  }
}
