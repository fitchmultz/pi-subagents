import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LayoutFrame } from "../agent/observe-layout.ts";
import type { IntercomConfig } from "./config.ts";
import type { IntercomConnection } from "./connection.ts";
import { RemoteDevices } from "./devices.ts";
import type { RosterRecovery } from "./roster.ts";
import { sessionNameConflicts, sessionTargetFormatter } from "./session-targets.ts";
import type { SessionInfo } from "./types.ts";
import { formatRosterRecovery } from "./ui/session-format.ts";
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
  return sessions
    .filter((peer) => peer.id !== self)
    .sort((a, b) => Number(Boolean(b.workingOn)) - Number(Boolean(a.workingOn)))
    .map((peer) => {
      const name = peerLabel(peer, hasNameConflict, target, device);
      return [name, peer.status, peer.workingOn, peer.gitRepo].filter(Boolean).join(" · ");
    });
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
        try {
          const { sessions, self, recovery, idle } = await list(device);
          const rows = peerRows(sessions, self, device === local ? undefined : device, recovery);
          const count = `${rows.length} ${rows.length === 1 ? "peer" : "peers"}`;
          let status = `${count} listed`;
          if (recovery !== undefined) {
            status = `recovering · ${count} confirmed`;
          } else if (idle === true) {
            status = "idle · no broker";
          } else if (self !== undefined || rows.length > 0) {
            status = `online · ${count}`;
          }
          sections.set(device, [
            `${device} · ${status}`,
            ...(recovery === undefined ? [] : [formatRosterRecovery(recovery)]),
            ...rows,
          ]);
        } catch (error) {
          const reason = stripVTControlCharacters(errorMessage(error)).replace(/\s+/gu, " ");
          sections.set(device, [`${device} · unavailable · ${reason}`]);
        }
        if (!signal.aborted) {
          update?.();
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
  try {
    void load(() => refresh?.()).catch((error: unknown) => {
      if (!signal.aborted) {
        ctx.ui.notify(errorMessage(error), "error");
      }
    });
    const {
      Container,
      ScrollView,
      Text,
      VStack,
      actionText,
      dispatchLayoutMouse,
      renderLayoutFrame,
    } = await import("../agent/observe-layout.ts");
    await ctx.ui.custom<boolean>(
      (tui, theme, keys, done) => {
        const body = new Container();
        const scroll = new ScrollView(body, { primary: true, scrollbar: "auto" });
        const root = new VStack();
        const close = keys.getKeys("tui.select.cancel")[0] ?? "esc";
        root.addChild(
          actionText(theme.fg("dim", `Intercom peers · ${close} close`), () => done(true)),
          { basis: 1 },
        );
        root.addChild(scroll, { basis: 0, grow: 1 });
        const update = () => {
          body.clear();
          for (const [title, ...rows] of sections.values()) {
            body.addChild(new Text(theme.bold(theme.fg("accent", title ?? "")), 0, 0));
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
