import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { resolveAgentDir } from "./agent-dir.ts";
import { intercomConfigPath, loadConfig, type IntercomConfig } from "./config.ts";
import { readIntercomLineage } from "./identity.ts";
import { IntercomLifecycle } from "./lifecycle.ts";
import { InboundJournal } from "./inbound-journal.ts";
import { InboundDeliveryOwner } from "./inbound-delivery.ts";
import { IntercomConnection } from "./connection.ts";
import { IntercomInbound } from "./inbound.ts";
import type { IntercomTools } from "./tools.ts";
import type * as Peers from "./peers.ts";
import { IntercomSessionEvents } from "./session-events.ts";
import { registerProjectLeads } from "./project-leads.ts";
import { registerSiblings } from "./siblings.ts";
import { registerIntercomTools } from "./tool-registration.ts";
import { isParkRequest, PARK, PARKED_HISTORY, WAKE, type WakeResult } from "../shared/parking.ts";
import type { NativeHistory } from "./last-message.ts";
import { BackgroundReporter } from "../shared/background-reporting.ts";
import type { CompactCards } from "../shared/compact-cards.ts";
import { isToolHostEvent } from "../shared/tool-host.ts";
import { toolError } from "./tool-arguments.ts";

/** The agent runtime answers for its exited parked child from the captured native session. */
function parkedHistory(pi: ExtensionAPI, peer: string): Promise<NativeHistory | undefined> {
  let history: Promise<NativeHistory | undefined> | undefined;
  pi.events.emit(PARKED_HISTORY, {
    peer,
    reply: (found: Promise<NativeHistory | undefined>) => {
      history = found;
    },
  });
  return history ?? Promise.reject(new Error("No agent runtime owns parked history."));
}

function wakeParked(pi: ExtensionAPI, peer: string, signal?: AbortSignal): Promise<WakeResult> {
  let result: Promise<WakeResult> | undefined;
  pi.events.emit(WAKE, {
    peer,
    signal,
    reply: (outcome: Promise<WakeResult>) => {
      result = outcome;
    },
  });
  return (
    result ??
    Promise.resolve({ status: "failed", reason: "No agent runtime owns this parked child." })
  );
}

function setupReporting(pi: ExtensionAPI) {
  let configError: string | undefined;
  const reportConfig = (message: string) => {
    configError = message;
  };
  let activeAgentDir = resolveAgentDir();
  let loaded = loadConfig(reportConfig, activeAgentDir);
  const config: IntercomConfig = {
    get brokerCommand() {
      return loaded.brokerCommand;
    },
    get brokerArgs() {
      return loaded.brokerArgs;
    },
    get confirmSend() {
      return loaded.confirmSend;
    },
    get status() {
      return loaded.status;
    },
    get sendTimeoutMs() {
      return loaded.sendTimeoutMs;
    },
    get listTimeoutMs() {
      return loaded.listTimeoutMs;
    },
    get device() {
      return loaded.device;
    },
    get otherDevices() {
      return loaded.otherDevices;
    },
  };
  const lineage = readIntercomLineage();
  const lifecycle = new IntercomLifecycle(pi, config, lineage);
  const reporter = new BackgroundReporter(() => lifecycle.live());
  let pendingConfigError = configError;
  pi.on("session_start", (event, ctx) => {
    reporter.start();
    if (!isToolHostEvent(event)) {
      activeAgentDir = resolveAgentDir(ctx, event);
      configError = undefined;
      loaded = loadConfig(reportConfig, activeAgentDir);
      pendingConfigError = configError;
    }
    if (pendingConfigError !== undefined) {
      if (ctx.hasUI) {
        ctx.ui.notify(pendingConfigError, "warning");
      } else {
        console.error(pendingConfigError);
      }
      pendingConfigError = undefined;
    }
  });
  pi.on("session_shutdown", () => reporter.shutdown());
  return {
    config,
    lifecycle,
    reporter,
    child: lineage !== undefined,
    configPath: () => intercomConfigPath(activeAgentDir),
  };
}

function registerParkingHooks(
  pi: ExtensionAPI,
  owners: {
    readonly connection: IntercomConnection;
    readonly inbound: IntercomInbound;
    readonly journal: InboundJournal;
    readonly delivery: InboundDeliveryOwner;
  },
): void {
  const { connection, inbound, journal, delivery } = owners;
  pi.events.on(PARK, (request) => {
    if (isParkRequest(request)) {
      request.reply(request.park ? connection.park() : connection.unpark());
    }
  });
  // Native fork sleep readiness; it vetoes only this package's own parking, never other saves.
  Reflect.apply(pi.on.bind(pi), undefined, [
    "working_session_save",
    () =>
      !connection.parking
        ? undefined
        : {
            blockers: [
              inbound.receiving > 0 && "intercom is receiving a message",
              journal.size > 0 && "intercom inbound messages await delivery",
              (delivery.restoring !== undefined || delivery.batching) &&
                "intercom delivery is restoring",
              connection.reconnectedWhileParking && "intercom reconnected while parking",
            ].filter((blocker) => typeof blocker === "string"),
          },
  ]);
}

export default function piIntercomExtension(pi: ExtensionAPI, compactCards?: CompactCards): void {
  const { config, lifecycle, reporter, child, configPath } = setupReporting(pi);
  const journal = new InboundJournal(pi, lifecycle);
  const connection = new IntercomConnection(
    lifecycle,
    config,
    {
      gitMoved: () => publishWaitingLead?.(),
      receipt: (query) => journal.receipt(query),
      incoming: (ctx, from, message) => inbound.receive(ctx, from, message),
      parkedHistory: (peer) => parkedHistory(pi, peer.id),
      wake: (peer, signal) => wakeParked(pi, peer, signal),
    },
    reporter,
  );
  const delivery = new InboundDeliveryOwner(pi, lifecycle, journal, {
    syncStatus: () => connection.syncStatus(),
    reporter,
  });
  lifecycle.registerContextEvents(() => connection.syncStatus());
  const inbound = new IntercomInbound(lifecycle, {
    delivery,
    journal,
    connection,
  });
  let toolsPromise: Promise<IntercomTools> | undefined;
  const loadTools = (): Promise<IntercomTools> => {
    // Retain rejected promises instead of resetting toolsPromise: under Jiti's moduleCache:false
    // host loader, retrying a module that threw mid-evaluation returns a partially evaluated
    // module with undefined exports instead of rethrowing (unjs/jiti#487).
    // /reload creates a fresh loader. A failed native ESM dependency may still need a restart.
    toolsPromise ??= Promise.all([
      import("./devices.ts"),
      import("./outbound.ts"),
      import("./inspection.ts"),
      import("./tools.ts"),
    ]).then(
      ([{ RemoteDevices }, { IntercomOutbound }, { IntercomInspection }, { IntercomTools }]) => {
        const devices = new RemoteDevices(config, child, configPath);
        const outbound = new IntercomOutbound(
          {
            pi,
            lifecycle,
            connection,
            devices,
            journal,
          },
          config,
        );
        const inspection = new IntercomInspection(journal, devices);
        return new IntercomTools({ connection, outbound, inspection });
      },
    );
    return toolsPromise;
  };
  let peersPromise: Promise<typeof Peers> | undefined;
  const loadPeers = () => {
    peersPromise ??= import("./peers.ts");
    return peersPromise;
  };
  let warmup: NodeJS.Timeout | undefined;
  let toolHost = false;
  pi.on("session_start", (event) => {
    if (isToolHostEvent(event)) {
      clearTimeout(warmup);
      warmup = undefined;
      return;
    }
    // Children can also use Intercom. Pin the tool and broker modules after startup
    // yields, without opening a connection or delaying an earlier tool call.
    warmup ??= setTimeout(() => {
      warmup = undefined;
      void Promise.all([
        loadTools(),
        connection.loadBroker(),
        child ? undefined : loadPeers(),
      ]).catch((error: unknown) => {
        reporter.report(
          "intercom-tool-warmup",
          `Intercom tool warmup: ${error instanceof Error ? error.message : String(error)}. Try /reload in interactive Pi, or restart Pi to retry.`,
        );
      });
    }, 0).unref();
  });
  pi.on("session_shutdown", () => {
    clearTimeout(warmup);
    warmup = undefined;
  });
  new IntercomSessionEvents(pi, {
    lifecycle,
    connection,
    delivery,
    journal,
    setToolHost: (next) => {
      toolHost = next;
    },
  }).register();
  let publishWaitingLead: (() => void) | undefined;
  if (child) {
    registerSiblings(pi, lifecycle, connection);
  } else {
    publishWaitingLead = registerProjectLeads(pi, lifecycle, connection, config);
    pi.registerCommand("peers", {
      description: "Show Intercom peers, work claims and device availability",
      handler: async (_args, ctx) => {
        const peers = toolHost ? undefined : await loadPeers();
        if (peers !== undefined && !toolHost) {
          await peers.showPeers(ctx, config, connection, configPath);
        }
      },
    });
  }
  registerIntercomTools(
    pi,
    {
      execute: async (params, signal, ctx) =>
        toolHost
          ? toolError("Intercom is disabled in tool-host mode.")
          : (await loadTools()).execute(params, signal, ctx),
    },
    child ? undefined : compactCards,
  );
  registerParkingHooks(pi, { connection, inbound, journal, delivery });
}
