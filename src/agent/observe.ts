import { SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container } from "@earendil-works/pi-tui";
import { resolveAgentDir } from "../pi-intercom/agent-dir.ts";
import { errorText } from "./host.ts";
import { ObserverStore, type ScanTrigger } from "./observe-store.ts";
import { populateStrip, type WidgetSnapshot } from "./observe-strip.ts";
import type * as ObserveScreenMod from "./observe-screen.ts";

const STATUS_KEY = "agent-observer";

interface ScreenHandle {
  readonly close: () => void;
  readonly refresh: () => void;
  readonly activity: () => void;
}

export class Observer {
  private readonly ctx: ExtensionContext;
  private readonly owner: string;
  private readonly store: ObserverStore;
  /** The open overlay, or undefined while no screen reads this inventory. */
  private screen?: ScreenHandle | undefined;
  private widgetTimer: NodeJS.Timeout | undefined;
  private readonly loadScreen: () => Promise<typeof ObserveScreenMod>;
  private readonly agentDir: string | undefined;
  private widgetCache?:
    | {
        signature: string;
        readonly render: (snapshot: WidgetSnapshot) => void;
      }
    | undefined;

  constructor(
    ctx: ExtensionContext,
    base: string,
    changed: () => void,
    loadScreen: () => Promise<typeof ObserveScreenMod> = () => import("./observe-screen.ts"),
    agentDir?: string,
  ) {
    this.ctx = ctx;
    this.owner = ctx.sessionManager.getSessionId();
    this.loadScreen = loadScreen;
    this.agentDir = agentDir;
    this.store = new ObserverStore({
      owner: this.owner,
      base,
      sessionManager: ctx.sessionManager,
      onUpdate: () => {
        this.widget();
        this.screen?.refresh();
        changed();
      },
      onError: () => {
        this.widget();
      },
      onActivity: () => {
        this.widget();
        this.screen?.activity();
      },
    });
  }

  dispose(): void {
    if (this.store.disposed) {
      return;
    }
    clearTimeout(this.widgetTimer);
    this.store.dispose();
    this.widgetCache = undefined;
    this.screen?.close();
    this.screen = undefined;
    this.ctx.ui.setWidget(STATUS_KEY, undefined);
  }

  prioritize(runId: string): void {
    this.store.prioritize(runId);
  }

  get needsRefresh(): boolean {
    return this.store.needsRefresh;
  }

  get hasPendingBatch(): boolean {
    return this.store.hasPendingBatch;
  }

  scan(trigger?: ScanTrigger): void {
    this.store.scan(trigger);
  }

  recoverActivity(): void {
    this.store.recoverActivity();
  }

  private widget(): void {
    this.widgetTimer ??= setTimeout(() => {
      this.widgetTimer = undefined;
      this.renderWidget();
    }, 250).unref();
  }

  private renderWidget(): void {
    const ctx = this.ctx;
    if (this.store.disposed) {
      return;
    }
    const rows = this.store.strip();
    if (rows.length === 0 && this.store.ready) {
      if (this.widgetCache) {
        ctx.ui.setWidget(STATUS_KEY, undefined);
      }
      this.widgetCache = undefined;
      return;
    }
    const visible = rows.slice(0, 4);
    const more = rows.length - visible.length;
    const snapshot = {
      status: this.store.status(),
      attention: this.store.hasAttention,
      rows: visible,
      more,
      error: this.store.error(),
    };
    const signature = JSON.stringify(snapshot);
    if (signature === this.widgetCache?.signature) {
      return;
    }
    if (this.widgetCache) {
      this.widgetCache.signature = signature;
      this.widgetCache.render(snapshot);
      return;
    }
    ctx.ui.setWidget(
      STATUS_KEY,
      (tui, theme) => {
        const content = new Container();
        let shown: WidgetSnapshot = snapshot;
        const open = (id: string) => {
          if (this.store.disposed) {
            return;
          }
          void this.show(id, ctx).catch((error: unknown) => {
            ctx.ui.notify(errorText(error), "error");
          });
        };
        const build = () => {
          populateStrip(content, theme, shown, open);
        };
        build();
        this.widgetCache = {
          signature,
          render: (next) => {
            shown = next;
            build();
            tui.requestRender();
          },
        };
        return {
          render: (width) => content.render(width),
          handleMouse: (event) => content.handleMouse(event),
          invalidate: build,
        };
      },
      { placement: "aboveEditor" },
    );
  }

  async show(args: string, ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("/agents is a read-only interactive main-session view.", "info");
      return;
    }
    const { ObserverScreen } = await this.loadScreen();
    if (ctx.sessionManager.getSessionId() !== this.owner || this.store.disposed) {
      return;
    }
    this.screen?.close();
    this.store.setActivityLimit(32);
    this.store.setUsageTracking(true);
    this.scan();
    let ownedHandle: ScreenHandle | undefined;
    let disposeOwned: (() => void) | undefined;
    try {
      await ctx.ui.custom<boolean>(
        (tui, theme, keys, done) => {
          const screen = new ObserverScreen({
            data: {
              inventory: () => this.store.inventory(),
              allRows: () => this.store.allRows(),
              totalCount: () => this.store.totalCount(),
              usageSummary: () => this.store.usageSummary(),
              checking: () => this.store.checking(),
              row: (id) => this.store.row(id),
              status: () => this.store.status(),
              error: () => this.store.error(),
              watch: (id) => this.store.watch(id),
              details: (id) => this.store.details(id),
            },
            tui,
            theme,
            keys,
            done: () => done(true),
            selected: args.trim(),
            hideThinking: SettingsManager.create(
              ctx.cwd,
              this.agentDir ?? resolveAgentDir(ctx),
            ).getHideThinkingBlock(),
          });
          const handle: ScreenHandle = {
            close: () => done(true),
            refresh: () => screen.update(),
            activity: () => screen.refreshActivity(),
          };
          ownedHandle = handle;
          this.screen = handle;
          const dispose = screen.dispose.bind(screen);
          let disposed = false;
          const cleanup = (): void => {
            if (!disposed) {
              disposed = true;
              dispose();
            }
            if (this.screen === handle) {
              this.screen = undefined;
              this.store.setActivityLimit(4);
              this.store.setUsageTracking(false);
            }
          };
          disposeOwned = cleanup;
          screen.dispose = cleanup;
          return screen;
        },
        {
          overlay: true,
          overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 },
        },
      );
    } finally {
      disposeOwned?.();
      if (this.screen === ownedHandle) {
        this.screen = undefined;
      }
      if (this.screen === undefined) {
        this.store.setActivityLimit(4);
        this.store.setUsageTracking(false);
      }
    }
  }
}
