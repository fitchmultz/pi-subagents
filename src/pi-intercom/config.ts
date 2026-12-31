import { closeSync, fstatSync, openSync, readFileSync, statSync, type BigIntStats } from "node:fs";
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

// Re-verify freshly written files until coarse filesystem timestamps have ticked past the write
// (4-10 ms on Linux coarse clocks, 15.6 ms on Windows NTFS; 2 s on whole-second filesystems).
const COARSE_SETTLE_NS = 50_000_000n;
const SECOND_SETTLE_NS = 2_000_000_000n;
const realSystemNowMs = Date.now.bind(Date);

interface FileIdentity {
  readonly key: string;
  readonly latestNs: bigint;
  readonly settleNs: bigint;
}

type PathProbe =
  | { readonly kind: "file"; readonly identity: FileIdentity }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly code: string; readonly message: string };

type CachedEntry =
  | { readonly path: string; readonly kind: "missing"; readonly config: IntercomConfig }
  | {
      readonly path: string;
      readonly kind: "error";
      readonly code: string;
      readonly message: string;
      readonly config: IntercomConfig;
    }
  | {
      readonly path: string;
      readonly kind: "file";
      readonly key: string;
      readonly since: bigint;
      readonly stable: boolean;
      readonly raw: string | undefined;
      readonly errorMessage: string | undefined;
      readonly config: IntercomConfig;
    };

type VerifiedRead =
  | {
      readonly kind: "raw";
      readonly raw: string;
      readonly identity: FileIdentity;
      readonly verified: boolean;
    }
  | {
      readonly kind: "error";
      readonly error: unknown;
      readonly identity: FileIdentity;
      readonly verified: boolean;
    };

function statIdentity(stat: BigIntStats): FileIdentity {
  const latestNs = stat.mtimeNs > stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs;
  const wholeSeconds = stat.mtimeNs % 1_000_000_000n === 0n && stat.ctimeNs % 1_000_000_000n === 0n;
  return {
    key: `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    latestNs,
    settleNs: wholeSeconds ? SECOND_SETTLE_NS : COARSE_SETTLE_NS,
  };
}

function probeConfigPath(configPath: string): PathProbe {
  try {
    return { kind: "file", identity: statIdentity(statSync(configPath, { bigint: true })) };
  } catch (error) {
    if (isMissingPathError(error)) {
      return { kind: "missing" };
    }
    const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : "UNKNOWN";
    return { kind: "error", code, message: configLoadError(configPath, error) };
  }
}

function readVerifiedOnce(configPath: string, fallbackIdentity: FileIdentity): VerifiedRead {
  let identity = fallbackIdentity;
  try {
    const fd = openSync(configPath, "r");
    try {
      const before = fstatSync(fd, { bigint: true });
      identity = statIdentity(before);
      if (!before.isFile()) {
        throw new Error("Config path must be a regular file");
      }
      const raw = readFileSync(fd, "utf-8");
      const after = statIdentity(fstatSync(fd, { bigint: true }));
      const pathAfter = probeConfigPath(configPath);
      const verified =
        identity.key === after.key &&
        pathAfter.kind === "file" &&
        pathAfter.identity.key === identity.key;
      return { kind: "raw", raw, identity, verified };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    const pathAfter = probeConfigPath(configPath);
    const verified = pathAfter.kind === "file" && pathAfter.identity.key === identity.key;
    return { kind: "error", error, identity, verified };
  }
}

function readVerifiedFile(configPath: string, fallbackIdentity: FileIdentity): VerifiedRead {
  const first = readVerifiedOnce(configPath, fallbackIdentity);
  if (first.verified) {
    return first;
  }
  const secondProbe = probeConfigPath(configPath);
  if (secondProbe.kind !== "file") {
    return first;
  }
  return readVerifiedOnce(configPath, secondProbe.identity);
}

function isSettled(
  identity: FileIdentity,
  verified: boolean,
  unchanged: boolean,
  previousSince: bigint | undefined,
  hrNow: bigint,
): boolean {
  if (!verified) {
    return false;
  }
  const wallNowNs = BigInt(realSystemNowMs()) * 1_000_000n;
  if (wallNowNs >= identity.latestNs && wallNowNs - identity.latestNs >= identity.settleNs) {
    return true;
  }
  return unchanged && previousSince !== undefined && hrNow - previousSince >= identity.settleNs;
}

function isSameFileEntry(
  entry: CachedEntry | undefined,
  path: string,
  key: string,
): entry is Extract<CachedEntry, { readonly kind: "file" }> {
  return entry?.kind === "file" && entry.path === path && entry.key === key;
}

function parseOrDefault(
  path: string,
  raw: string,
  report: (message: string) => void,
): { readonly config: IntercomConfig; readonly errorMessage: string | undefined } {
  try {
    return { config: parseIntercomConfigText(raw), errorMessage: undefined };
  } catch (error) {
    const message = configLoadError(path, error);
    report(message);
    return { config: { ...defaults }, errorMessage: message };
  }
}

/** File-identity config cache with no TTL, long-lived fd, or filesystem watcher. */
export class IntercomConfigCache {
  private cached: CachedEntry | undefined;
  private readonly configPath: () => string;
  private readonly report: (message: string) => void;

  constructor(
    configPath: () => string = intercomConfigPath,
    report: (message: string) => void = (message) => {
      console.error(message);
    },
  ) {
    this.configPath = configPath;
    this.report = report;
  }

  read(): IntercomConfig {
    return this.reload() ?? this.cached?.config ?? { ...defaults };
  }

  /** Returns the updated config on initial load or change; undefined when unchanged. */
  reload(): IntercomConfig | undefined {
    const path = this.configPath();
    const probe = probeConfigPath(path);
    if (probe.kind === "missing") {
      return this.applyMissing(path);
    }
    if (probe.kind === "error") {
      return this.applyPathError(path, probe.code, probe.message);
    }
    return this.applyFile(path, probe.identity);
  }

  private applyMissing(path: string): IntercomConfig | undefined {
    if (this.cached?.kind === "missing" && this.cached.path === path) {
      return undefined;
    }
    const config = { ...defaults };
    this.cached = { path, kind: "missing", config };
    return config;
  }

  private applyPathError(path: string, code: string, message: string): IntercomConfig | undefined {
    if (
      this.cached?.kind === "error" &&
      this.cached.path === path &&
      this.cached.code === code &&
      this.cached.message === message
    ) {
      return undefined;
    }
    this.report(message);
    const config = { ...defaults };
    this.cached = { path, kind: "error", code, message, config };
    return config;
  }

  private applyFile(path: string, identity: FileIdentity): IntercomConfig | undefined {
    const previous = this.cached;
    if (isSameFileEntry(previous, path, identity.key) && previous.stable) {
      return undefined;
    }
    const hrNow = process.hrtime.bigint();
    const result = readVerifiedFile(path, identity);
    if (result.kind === "error") {
      return this.applyReadError(path, result, previous, hrNow);
    }
    const matched = isSameFileEntry(previous, path, result.identity.key) ? previous : undefined;
    const unchangedBytes = matched !== undefined && matched.raw === result.raw;
    const stable = isSettled(
      result.identity,
      result.verified,
      unchangedBytes,
      matched?.since,
      hrNow,
    );
    if (unchangedBytes) {
      this.cached = result.verified ? { ...matched, stable } : undefined;
      return undefined;
    }
    const { config, errorMessage: parseError } = parseOrDefault(path, result.raw, this.report);
    this.cached = result.verified
      ? {
          path,
          kind: "file",
          key: result.identity.key,
          since: hrNow,
          stable,
          raw: result.raw,
          errorMessage: parseError,
          config,
        }
      : undefined;
    return config;
  }

  private applyReadError(
    path: string,
    result: Extract<VerifiedRead, { readonly kind: "error" }>,
    previous: CachedEntry | undefined,
    hrNow: bigint,
  ): IntercomConfig | undefined {
    if (isMissingPathError(result.error)) {
      const after = probeConfigPath(path);
      if (after.kind === "missing") {
        return this.applyMissing(path);
      }
      if (after.kind === "error") {
        return this.applyPathError(path, after.code, after.message);
      }
      this.cached = undefined;
      return readIntercomConfig(path, this.report);
    }
    const message = configLoadError(path, result.error);
    const matched = isSameFileEntry(previous, path, result.identity.key) ? previous : undefined;
    const unchangedError =
      matched !== undefined && matched.raw === undefined && matched.errorMessage === message;
    const stable = isSettled(
      result.identity,
      result.verified,
      unchangedError,
      matched?.since,
      hrNow,
    );
    if (unchangedError) {
      this.cached = result.verified ? { ...matched, stable } : undefined;
      return undefined;
    }
    this.report(message);
    const config = { ...defaults };
    this.cached = result.verified
      ? {
          path,
          kind: "file",
          key: result.identity.key,
          since: hrNow,
          stable,
          raw: undefined,
          errorMessage: message,
          config,
        }
      : undefined;
    return config;
  }
}
