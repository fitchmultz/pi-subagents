import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LayoutFrame } from "../agent/observe-layout.ts";
import type { IntercomConfig } from "./config.ts";
import type { IntercomConnection } from "./connection.ts";
import { RemoteDevices } from "./devices.ts";
import { normalizeLine } from "./message-format.ts";
import type { RosterRecovery } from "./roster.ts";
import { sessionNameConflicts, sessionTargetFormatter } from "./session-targets.ts";
import type { SessionInfo } from "./types.ts";
import { checkoutLabels, formatRosterRecovery } from "./ui/session-format.ts";
import { errorMessage } from "./validation.ts";

function peerLabel(
  peer: SessionInfo,
  hasNameConflict: ReturnType<typeof sessionNameConflicts>,
  target: ReturnType<typeof sessionTargetFormatter>,
  device?: string,
): string {
  const at = device === undefined ? "" : `@${device}`;
  if (peer.name === undefined || peer.name.trim() === "") {
    return `${target(peer)}${at}`;
  }
  if (!hasNameConflict(peer)) {
    return `${peer.name}${at}`;
  }
  return `${peer.name}${at} (${target(peer)}${at})`;
}

function peerRows(
  sessions: readonly SessionInfo[],
  self: string | null | undefined,
  device: string | undefined,
  recovery?: RosterRecovery,
): string[] {
  const target: ReturnType<typeof sessionTargetFormatter> =
    recovery === undefined ? sessionTargetFormatter(sessions) : ({ id }) => id;
  const hasNameConflict = recovery === undefined ? sessionNameConflicts(sessions) : () => true;
  const checkouts = checkoutLabels(sessions);
  return sessions
    .filter((peer) => peer.id !== self)
    .sort((a, b) => Number(Boolean(b.workingOn)) - Number(Boolean(a.workingOn)))
    .map((peer) => {
      const name = peerLabel(peer, hasNameConflict, target, device);
      const checkout = checkouts.get(peer.cwd);
      const duplicate = hasNameConflict(peer);
      return [
        name,
        duplicate ? checkout : undefined,
        peer.status,
        peer.workingOn,
        normalizeLine(peer.gitRepo) ?? (duplicate ? undefined : checkout),
      ]
        .filter(Boolean)
        .join(" · ");
    });
}

function rosterStatus(
  size: number,
  recovering: boolean,
  idle: boolean,
  connected: boolean,
): string {
  const count = `${size} ${size === 1 ? "peer" : "peers"}`;
  if (recovering) {
    return `recovering · ${count} confirmed`;
  }
  if (idle) {
    return "idle · no broker";
  }
  return connected || size > 0 ? `online · ${count}` : `${count} listed`;
}

/** Read presence only. A slow remote must not delay the local roster or closing the view. */
export async function showPeers(
  ctx: ExtensionContext,
  config: IntercomConfig,
  connection: Pick<IntercomConnection, "ensure">,
  configPath?: () => string,
): Promise<void> {
  const devices = new RemoteDevices(config, false, configPath);
  const local = config.device ?? "Local";
  const names = [local, ...(config.device === undefined ? [] : config.otherDevices)];
  const sections = new Map(names.map((device) => [device, [`${device} · checking…`]]));
  const snapshots = new Map<string, string>();
  const pending = new Set<string>();
  const controller = new AbortController();
  const { signal } = controller;
  async function list(device: string) {
    if (device === local) {
      const active = await connection.ensure();
      return {
        ...(await active.discoverSessions({ signal })),
        self: active.sessionId,
        idle: undefined,
      };
    }
    const result = await devices.list(device, signal);
    if ("refusal" in result) {
      throw new Error(result.refusal);
    }
    const listing = result.listings[0];
    if (!listing || "failure" in listing) {
      throw new Error(listing?.failure ?? "No reply");
    }
    return { ...listing, self: undefined };
  }
  async function load(update?: () => void): Promise<void> {
    await Promise.all(
      names.map(async (device) => {
        if (pending.has(device)) {
          return;
        }
        pending.add(device);
        try {
          const { sessions, self, recovery, idle } = await list(device);
          if (signal.aborted) {
            return;
          }
          const rows = peerRows(sessions, self, device === local ? undefined : device, recovery);
          const status = rosterStatus(
            rows.length,
            recovery !== undefined,
            idle === true,
            self !== undefined,
          );
          snapshots.set(device, new Date().toLocaleTimeString([], { hour12: false }));
          sections.set(device, [
            `${device} · ${status}`,
            ...(recovery === undefined ? [] : [formatRosterRecovery(recovery)]),
            ...rows,
          ]);
        } catch (error) {
          const reason = stripVTControlCharacters(errorMessage(error)).replace(/\s+/gu, " ");
          const previous = snapshots.has(device) ? (sections.get(device)?.slice(1) ?? []) : [];
          sections.set(device, [`${device} · unavailable · ${reason}`, ...previous]);
        } finally {
          pending.delete(device);
          if (!signal.aborted) {
            update?.();
          }
        }
      }),
    );
  }
  if (ctx.mode !== "tui") {
    await load();
    const report = [...sections.values()].map((lines) => lines.join("\n")).join("\n\n");
    if (ctx.hasUI) {
      ctx.ui.notify(report, "info");
    } else {
      console.log(report);
    }
    return;
  }
  let refresh: (() => void) | undefined;
  const loadSnapshot = () => {
    void load(() => refresh?.()).catch((error: unknown) => {
      if (!signal.aborted) {
        ctx.ui.notify(errorMessage(error), "error");
      }
    });
  };
  try {
    loadSnapshot();
    const {
      Container,
      ScrollView,
      Text,
      VStack,
      actionHints,
      dispatchLayoutMouse,
      matchesKey,
      renderLayoutFrame,
    } = await import("../agent/observe-layout.ts");
    await ctx.ui.custom<boolean>(
      (tui, theme, keys, done) => {
        const body = new Container();
        const scroll = new ScrollView(body, { primary: true, scrollbar: "auto" });
        const root = new VStack();
        const close = keys.getKeys("tui.select.cancel")[0] ?? "esc";
        const header = new Text("", 0, 0);
        root.addChild(header, { basis: 1 });
        const reload = () => {
          loadSnapshot();
          refresh?.();
        };
        root.addChild(
          actionHints([
            { text: theme.fg("dim", "r refresh"), action: reload },
            { text: theme.fg("dim", `${close} close`), action: () => done(true) },
          ]),
          { basis: 1 },
        );
        root.addChild(scroll, { basis: 0, grow: 1 });
        const update = () => {
          const timestamp = snapshots.get(local);
          const loading = pending.has(local);
          let snapshot = loading ? "checking…" : "snapshot unavailable";
          if (timestamp !== undefined) {
            snapshot = `snapshot ${timestamp}${loading ? " · refreshing…" : ""}`;
          }
          header.setText(theme.fg("dim", `Intercom peers · ${snapshot}`));
          body.clear();
          for (const [device, [title = "", ...rows]] of sections) {
            const asOf = device === local ? undefined : snapshots.get(device);
            const heading = asOf === undefined ? title : `${title} · snapshot ${asOf}`;
            body.addChild(new Text(theme.bold(theme.fg("accent", heading)), 0, 0));
            for (const row of rows) {
              body.addChild(new Text(row, 1, 0));
            }
          }
          tui.requestRender();
        };
        refresh = update;
        update();
        let frame: LayoutFrame | undefined;
        return {
          render(width) {
            frame = renderLayoutFrame(root, width, tui.terminal.rows, () => tui.requestRender());
            return frame.lines;
          },
          invalidate: () => root.invalidate(),
          handleMouse: (event) => frame && dispatchLayoutMouse(root, frame, event),
          handleInput(data) {
            if (keys.matches(data, "tui.select.cancel") || data === "q") {
              done(true);
            } else if (matchesKey(data, "r")) {
              reload();
            } else if (keys.matches(data, "tui.select.up")) {
              scroll.scrollBy(-1);
            } else if (keys.matches(data, "tui.select.down")) {
              scroll.scrollBy(1);
            } else if (keys.matches(data, "tui.select.pageUp")) {
              scroll.scrollBy(-scroll.viewportHeight);
            } else if (keys.matches(data, "tui.select.pageDown")) {
              scroll.scrollBy(scroll.viewportHeight);
            }
          },
          dispose: () => controller.abort(),
        };
      },
      {
        overlay: true,
        overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left", margin: 0 },
      },
    );
  } finally {
    controller.abort();
  }
}
