import { readFileSync } from "node:fs";
import { isRecord } from "../../shared/unknown.ts";

const release =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export function isBrokerVersion(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const match = release.exec(value);
  return match !== null && !(match[4]?.split(".").some((id) => /^0\d+$/.test(id)) ?? false);
}

function parts(version: string): string[] {
  if (!isBrokerVersion(version)) {
    throw new Error("Invalid broker version");
  }
  return version.replace("-", ".").split(".");
}

function compareId(a: string, b: string): number {
  const numericA = /^\d+$/.test(a);
  const numericB = /^\d+$/.test(b);
  if (numericA !== numericB) {
    return numericA ? -1 : 1;
  }
  if (numericA && a.length !== b.length) {
    return a.length - b.length;
  }
  return a < b ? -1 : 1;
}

export function compareVersions(left: string, right: string): number {
  const a = parts(left);
  const b = parts(right);
  for (const [i, id] of a.entries()) {
    const other = b[i];
    if (other === undefined) {
      return i === 3 ? -1 : 1;
    }
    if (id !== other) {
      return compareId(id, other);
    }
  }
  if (a.length === b.length) {
    return 0;
  }
  return a.length === 3 ? 1 : -1;
}

const manifest: unknown = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
);
if (!isRecord(manifest) || !isBrokerVersion(manifest.version)) {
  throw new Error("Invalid package version");
}
const version = manifest.version;
export function brokerPackageVersion(): string {
  return version;
}
