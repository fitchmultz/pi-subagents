import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isRecord } from "../../shared/unknown.ts";

interface ParsedSemver {
  readonly version: string;
  readonly build: readonly string[];
}

interface SemverApi {
  readonly parse: (version: string) => ParsedSemver | null;
  readonly compare: (left: string, right: string) => number;
}

let cachedSemver: SemverApi | undefined;

function isParsedSemver(value: unknown): value is ParsedSemver | null {
  return (
    value === null ||
    (isRecord(value) &&
      typeof value.version === "string" &&
      Array.isArray(value.build) &&
      value.build.every((item) => typeof item === "string"))
  );
}

function asUnary(value: unknown): (arg: string) => unknown {
  if (typeof value !== "function") {
    throw new TypeError("Invalid semver helper");
  }
  return (arg: string): unknown => Reflect.apply(value, undefined, [arg]);
}

function asBinary(value: unknown): (left: string, right: string) => unknown {
  if (typeof value !== "function") {
    throw new TypeError("Invalid semver helper");
  }
  return (left: string, right: string): unknown => Reflect.apply(value, undefined, [left, right]);
}

function semverApi() {
  if (cachedSemver === undefined) {
    const require = createRequire(import.meta.url);
    const rawParse = asUnary(require("semver/functions/parse.js"));
    const rawCompare = asBinary(require("semver/functions/compare.js"));
    cachedSemver = {
      parse: (version) => {
        const result = rawParse(version);
        if (!isParsedSemver(result)) {
          throw new TypeError("Invalid semver parse result");
        }
        return result;
      },
      compare: (left, right) => {
        const result = rawCompare(left, right);
        if (typeof result !== "number") {
          throw new TypeError("Invalid semver compare result");
        }
        return result;
      },
    };
  }
  return cachedSemver;
}

export function isBrokerVersion(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const parsed = semverApi().parse(value);
  if (parsed === null) {
    return false;
  }
  const canonical =
    parsed.build.length > 0 ? `${parsed.version}+${parsed.build.join(".")}` : parsed.version;
  return canonical === value;
}

export function compareVersions(left: string, right: string): number {
  return semverApi().compare(left, right);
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
