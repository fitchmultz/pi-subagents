import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { getPiAgentDir } from "./agent-dir.ts";
import { isAddressName, isRecord, isUnknownArray, normalizeLabel } from "./validation.ts";
import { errorMessage, hasErrorCode } from "../shared/unknown.ts";

export const MAX_TIMER_MS = 2_147_483_647;

export interface IntercomConfig {
  /** Broker command used to spawn the broker process (for example, Node or Bun). */
  readonly brokerCommand: string;
  /** Arguments passed to the broker command before the broker script path. */
  readonly brokerArgs: readonly string[];
  /** Require confirmation before non-reply sends from interactive sessions. */
  readonly confirmSend: boolean;
  /** Optional custom status suffix shown after automatic lifecycle status. */
  readonly status?: string | undefined;
  /** Broker delivery acknowledgement timeout, in milliseconds (default: 8000). */
  readonly sendTimeoutMs: number;
  /** Session list response timeout, in milliseconds (default: 5000). */
  readonly listTimeoutMs: number;
  /** This device's SSH alias, as the owner's other devices know it. */
  readonly device?: string | undefined;
  /** SSH aliases of the owner's other devices. Unset: no other device is reachable. */
  readonly otherDevices: readonly string[];
  /** Prefer published leads and reconcile on demand only while a stream is missing. */
  readonly passiveDevices?: readonly string[];
  /** Share local lead changes with other devices while work is active. */
  readonly publishLeads?: boolean;
}
const defaults = {
  brokerCommand: process.execPath,
  brokerArgs: [],
  confirmSend: false,
  status: undefined,
  sendTimeoutMs: 8_000,
  listTimeoutMs: 5_000,
  device: undefined,
  otherDevices: [],
  passiveDevices: [],
  publishLeads: false,
} satisfies IntercomConfig;
function configuredString(
  parsed: Readonly<Record<string, unknown>>,
  key: "brokerCommand" | "status",
): string | undefined {
  if (!Object.hasOwn(parsed, key)) {
    return defaults[key];
  }
  const value = parsed[key];
  if (typeof value !== "string") {
    throw new Error(`"${key}" must be a string`);
  }
  if (key === "status") {
    return normalizeLabel(value);
  }
  if (value.trim() === "") {
    throw new Error('"brokerCommand" must not be empty');
  }
  return value.trim();
}
function brokerCommand(parsed: Readonly<Record<string, unknown>>): string {
  return configuredString(parsed, "brokerCommand") ?? defaults.brokerCommand;
}
function configuredArgs(parsed: Readonly<Record<string, unknown>>): readonly string[] {
  if (!Object.hasOwn(parsed, "brokerArgs")) {
    return defaults.brokerArgs;
  }
  if (!isUnknownArray(parsed["brokerArgs"])) {
    throw new Error('"brokerArgs" must be an array');
  }
  return parsed["brokerArgs"].map((arg) => {
    if (typeof arg !== "string") {
      throw new Error('"brokerArgs" items must be strings');
    }
    return arg;
  });
}
function configuredBoolean(
  parsed: Readonly<Record<string, unknown>>,
  key: "confirmSend" | "publishLeads",
): boolean {
  if (!Object.hasOwn(parsed, key)) {
    return defaults[key];
  }
  const value = parsed[key];
  if (typeof value !== "boolean") {
    throw new Error(`"${key}" must be a boolean`);
  }
  return value;
}
function configuredTimeout(
  parsed: Readonly<Record<string, unknown>>,
  key: "sendTimeoutMs" | "listTimeoutMs",
): number {
  if (!Object.hasOwn(parsed, key)) {
    return defaults[key];
  }
  const value = parsed[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`"${key}" must be a positive integer`);
  }
  return Math.min(value, MAX_TIMER_MS);
}
function configuredDevice(parsed: Readonly<Record<string, unknown>>): string | undefined {
  if (!Object.hasOwn(parsed, "device")) {
    return defaults.device;
  }
  if (!isAddressName(parsed["device"])) {
    throw new Error('"device" must be an SSH alias of letters, digits, ".", "_" and "-"');
  }
  return parsed["device"];
}
function configuredDevices(
  parsed: Readonly<Record<string, unknown>>,
  key: "otherDevices" | "passiveDevices",
  self: string | undefined,
): readonly string[] {
  if (!Object.hasOwn(parsed, key)) {
    return defaults[key];
  }
  const devices = parsed[key];
  if (!isUnknownArray(devices) || !devices.every(isAddressName)) {
    throw new Error(
      `"${key}" must be an array of SSH aliases of letters, digits, ".", "_" and "-"`,
    );
  }
  // One list can be shared by every device: a device skips its own alias.
  const seen = new Set(self === undefined ? [] : [self.toLowerCase()]);
  return devices.filter((alias) => {
    const normalized = alias.toLowerCase();
    if (seen.has(normalized)) {
      return false;
    }
    seen.add(normalized);
    return true;
  });
}
export function intercomConfigPath(agentDir: string = getPiAgentDir()): string {
  return join(agentDir, "intercom", "config.json");
}
export function loadConfig(
  report: (message: string) => void = console.error,
  agentDir: string = getPiAgentDir(),
): IntercomConfig {
  return readIntercomConfig(intercomConfigPath(agentDir), report);
}

function parseIntercomConfigText(raw: string): IntercomConfig {
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error("Config must be a JSON object");
  }
  const device = configuredDevice(parsed);
  return {
    brokerCommand: brokerCommand(parsed),
    brokerArgs: configuredArgs(parsed),
    confirmSend: configuredBoolean(parsed, "confirmSend"),
    status: configuredString(parsed, "status"),
    sendTimeoutMs: configuredTimeout(parsed, "sendTimeoutMs"),
    listTimeoutMs: configuredTimeout(parsed, "listTimeoutMs"),
    device,
    otherDevices: configuredDevices(parsed, "otherDevices", device),
    passiveDevices: configuredDevices(parsed, "passiveDevices", device),
    publishLeads: configuredBoolean(parsed, "publishLeads"),
  };
}

function isMissingPathError(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR");
}

function configLoadError(configPath: string, error: unknown): string {
  return `Failed to load intercom config at ${configPath}: ${errorMessage(error)}. Using defaults.`;
}

export function readIntercomConfig(
  configPath: string,
  report: (message: string) => void = console.error,
): IntercomConfig {
  try {
    return parseIntercomConfigText(readFileSync(configPath, "utf-8"));
  } catch (error) {
    if (!isMissingPathError(error)) {
      report(configLoadError(configPath, error));
    }
    return { ...defaults };
  }
}

function sameConfigFile(before: BigIntStats, after: BigIntStats | undefined): boolean {
  return (
    after !== undefined &&
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  );
}

function configStat(path: string): BigIntStats | undefined {
  return statSync(path, { bigint: true, throwIfNoEntry: false });
}

function readVerifiedConfig(path: string, stat: BigIntStats): string | undefined {
  if (!stat.isFile()) {
    throw new Error("Config path must be a regular file");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!sameConfigFile(stat, fstatSync(fd, { bigint: true }))) {
      return undefined;
    }
    const raw = readFileSync(fd, "utf8");
    return sameConfigFile(stat, configStat(path)) ? raw : undefined;
  } finally {
    closeSync(fd);
  }
}

/** One cached generation for device leads. Other config consumers still load on demand. */
export function createIntercomConfigReader(): () => IntercomConfig {
  const fallback: IntercomConfig = { ...defaults };
  let cached:
    | { path: string; stat: BigIntStats; stable: boolean; raw: string; config: IntercomConfig }
    | undefined;
  let lastWarning: string | undefined;

  function warn(path: string, error: unknown): void {
    const message = configLoadError(path, error);
    if (message !== lastWarning) {
      console.error(message);
      lastWarning = message;
    }
  }

  function parse(path: string, raw: string): IntercomConfig {
    try {
      const config = parseIntercomConfigText(raw);
      lastWarning = undefined;
      return config;
    } catch (error) {
      warn(path, error);
      return fallback;
    }
  }

  return () => {
    const path = intercomConfigPath();
    const previous = cached?.path === path ? cached : undefined;
    try {
      const stat = configStat(path);
      if (stat !== undefined) {
        if (previous?.stable === true && sameConfigFile(previous.stat, stat)) {
          return previous.config;
        }
        const raw = readVerifiedConfig(path, stat);
        if (raw !== undefined) {
          const config = previous?.raw === raw ? previous.config : parse(path, raw);
          // Use an earlier access to this file as a filesystem clock witness. A restored
          // future atime does not prove the change tick is over. Without a witness, recheck
          // the bytes but reuse the parse.
          const stable = stat.atimeNs > stat.ctimeNs && stat.atimeMs <= BigInt(Date.now());
          cached = { path, stat, stable, raw, config };
          return config;
        }
      }
      lastWarning = undefined;
    } catch (error) {
      if (isMissingPathError(error)) {
        lastWarning = undefined;
      } else {
        warn(path, error);
      }
    }
    cached = undefined;
    return fallback;
  };
}
