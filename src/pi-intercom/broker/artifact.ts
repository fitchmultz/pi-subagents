import { readFileSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { parseArgs } from "node:util";
import { isRecord } from "../../shared/unknown.ts";

export function brokerCliArgs(args: string[]): {
  readonly upgrade?: boolean | undefined;
  readonly help?: boolean | undefined;
  readonly "replace-pid"?: string | undefined;
  readonly "artifact-probe"?: boolean | undefined;
} {
  return parseArgs({
    args,
    options: {
      upgrade: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      "replace-pid": { type: "string" },
      "artifact-probe": { type: "boolean" },
    },
  }).values;
}

export function isBrokerArtifact(value: unknown): value is string {
  return typeof value === "string" && /^v1:[a-f0-9]{64}$/.test(value);
}

/** Custom runtimes and Node preloads can run code before the recorder. Use
 * their existing launcher unchanged, without claiming equivalent runtime. */
export function brokerLaunchArgs(command: string, args: string[]): string[] {
  const [entry] = args;
  if (
    command !== process.execPath ||
    args.length !== 1 ||
    entry === undefined ||
    extname(entry) !== ".js" ||
    ["NODE_OPTIONS", "LD_PRELOAD", "LD_AUDIT", "DYLD_INSERT_LIBRARIES"].some(
      (key) => (process.env[key] ?? "") !== "",
    )
  ) {
    return args;
  }
  try {
    const bytes = readFileSync(join(dirname(entry), "artifact-preload.js"));
    return [`--import=data:text/javascript;base64,${bytes.toString("base64")}`, ...args];
  } catch {
    return args;
  }
}

function artifactCallback(method: "current" | "seal"): (() => unknown) | undefined {
  const source: unknown = Reflect.get(
    globalThis,
    Symbol.for("@fitchmultz/pi-subagents/broker-artifact"),
  );
  if (!isRecord(source)) {
    return undefined;
  }
  const callback = source[method];
  if (typeof callback !== "function") {
    return undefined;
  }
  return () => {
    const value: unknown = Reflect.apply(callback, undefined, []);
    return value;
  };
}

export async function sealBrokerArtifact(): Promise<string | undefined> {
  const value = await artifactCallback("seal")?.();
  return isBrokerArtifact(value) ? value : undefined;
}

export function runningBrokerArtifact(): string | undefined {
  const value = artifactCallback("current")?.();
  return isBrokerArtifact(value) ? value : undefined;
}
