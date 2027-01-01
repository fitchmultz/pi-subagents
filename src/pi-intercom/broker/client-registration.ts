import type { UnknownRecord } from "../../shared/unknown.ts";
import { REMOTE_CLI_MODEL } from "../remote-metadata.ts";
import type { SessionInfo } from "../types.ts";
import type { WakeMessages } from "./client-wake.ts";
import { isBrokerCommit, isBrokerVersion } from "./version.ts";

/** Everything one accepted registration negotiated; absent until `registered` arrives. */
export interface Registration {
  readonly hookWindow: boolean;
  readonly projectLeads: boolean;
  readonly siblingChanges: boolean;
  readonly brokerVersion: string | null;
  readonly brokerCommit: string | undefined;
  readonly brokerRoot: string | undefined;
  readonly sessionId: string;
  readonly guardedDelivery: boolean;
  readonly lastMessages: boolean;
  readonly lastCancel: boolean;
  readonly receiptReads: boolean;
  readonly parking: boolean;
  readonly wakeResults: boolean;
}

export function parseRegistration(msg: UnknownRecord): Registration {
  if (typeof msg["sessionId"] !== "string") {
    throw new Error("Invalid registered message");
  }
  return {
    hookWindow: typeof msg["hookWindow"] === "number",
    projectLeads: msg["projectLeads"] === 1,
    siblingChanges: msg["siblingChanges"] === 1,
    brokerVersion: isBrokerVersion(msg["brokerVersion"]) ? msg["brokerVersion"] : null,
    brokerCommit: isBrokerCommit(msg["brokerCommit"]) ? msg["brokerCommit"] : undefined,
    brokerRoot: typeof msg["brokerRoot"] === "string" ? msg["brokerRoot"] : undefined,
    sessionId: msg["sessionId"],
    guardedDelivery: msg["guardedDelivery"] === 1,
    lastMessages: msg["lastMessages"] === true,
    receiptReads: msg["receiptReads"] === 1,
    lastCancel: msg["lastCancel"] === 1,
    parking: msg["parking"] === true,
    wakeResults: msg["wakeResults"] === 1,
  };
}

export interface RegistrationFrame extends UnknownRecord {
  readonly type: "register";
  readonly session: Omit<SessionInfo, "id">;
}

export function registrationFrame(
  session: Omit<SessionInfo, "id">,
  requestedId: string | undefined,
  lastReader: boolean,
  hookWindow: number | undefined,
  wake: ReturnType<WakeMessages["registration"]>,
  observesDepartures = false,
): RegistrationFrame {
  const {
    activeSubagents: _activeSubagents,
    activeBackgroundJobs: _activeBackgroundJobs,
    ...registerSession
  } = session;
  return {
    type: "register",
    session: { ...registerSession, lastReader },
    hookWindow,
    sessionLeft: observesDepartures ? undefined : false,
    requestedId,
    lastMessages: true,
    placementUncertainty: 1,
    parking: true,
    receiptReads: 1,
    guardedDelivery: 1,
    ...(session.model !== REMOTE_CLI_MODEL ? { standby: 1 } : {}),
    ...(session.parentSessionId !== undefined ? { siblingChanges: 1 } : {}),
    ...wake,
  };
}
