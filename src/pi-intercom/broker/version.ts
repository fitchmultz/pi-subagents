import { readFileSync } from "node:fs";
import semver from "semver";
import { isRecord } from "../../shared/unknown.ts";

export function isBrokerVersion(value: unknown): value is string {
  return typeof value === "string" && semver.valid(value) === value;
}

export function compareVersions(left: string, right: string): number {
  return semver.compare(left, right);
}

let cachedVersion: string | undefined;

function loadPackageVersion(): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  } catch {
    return "0.0.0";
  }
  if (!isRecord(manifest) || manifest.version === undefined) {
    return "0.0.0";
  }
  if (!isBrokerVersion(manifest.version)) {
    throw new Error("Invalid package version");
  }
  return manifest.version;
}

export function brokerPackageVersion(): string {
  cachedVersion ??= loadPackageVersion();
  return cachedVersion;
}
