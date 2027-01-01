import { hash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { hasErrorCode, isRecord } from "../../shared/unknown.ts";
import { getPiAgentDir } from "../agent-dir.ts";
import { getBrokerRuntimeDir } from "./paths.ts";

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

const sessionEnvironment = new Set(["SSH_CLIENT", "SSH_CONNECTION", "SSH_TTY"]);
const runtimeEnvironment =
  /^(?:HOME|LOGNAME|USER|SHELL|PREFIX|TMP(?:DIR)?|TEMP|TZ|LANG(?:UAGE)?|LC_.+|SSH_.+|GIT_.+|NODE_.+|LD_.+|DYLD_.+|XDG_CONFIG_HOME)$/;

interface ExecutableResolution {
  readonly selected: string;
  readonly image: string;
  readonly native: boolean;
}

function nativeExecutable(image: string): boolean {
  const fd = openSync(image, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const header = Buffer.alloc(4);
    if (!fstatSync(fd).isFile() || readSync(fd, header) !== header.byteLength) {
      return false;
    }
    // ELF, Mach-O, and universal Mach-O images. Scripts and other launchers
    // can interpret PATH themselves, even if our direct resolution is unchanged.
    return [
      "7f454c46",
      "feedface",
      "cefaedfe",
      "feedfacf",
      "cffaedfe",
      "cafebabe",
      "bebafeca",
      "cafebabf",
      "bfbafeca",
    ].includes(header.toString("hex"));
  } finally {
    closeSync(fd);
  }
}

function executableResolution(
  command: string,
  cwd: string,
  searchPath: readonly string[],
): ExecutableResolution | null {
  const candidates = isAbsolute(command)
    ? [command]
    : searchPath.map((dir) => resolve(cwd, dir, command));
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) {
        continue;
      }
      accessSync(candidate, constants.X_OK);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].some((code) => hasErrorCode(error, code))) {
        throw error;
      }
      continue;
    }
    // If a chosen executable changes or cannot be inspected, decline proof
    // rather than treating another PATH entry as the command that would run.
    const image = realpathSync(candidate);
    return { selected: candidate, image, native: nativeExecutable(image) };
  }
  return null;
}

function artifactWithRuntime(loaded: unknown): string | undefined {
  const path = process.env["PATH"];
  if (!isBrokerArtifact(loaded) || path === undefined) {
    return undefined;
  }
  try {
    const cwd = process.cwd();
    const searchPath = path.split(delimiter);
    // These are the broker's direct PATH lookups; Node itself is identified by
    // its running image. Re-resolve them when reporting, since the next child
    // need not see the same executable that was on PATH at broker startup.
    const ssh = executableResolution("ssh", cwd, searchPath);
    const git = [executableResolution("git", cwd, searchPath)];
    if (!searchPath.every(isAbsolute)) {
      git.push(executableResolution("git", dirname(process.execPath), searchPath));
    }
    const commands = [
      ssh,
      ...git,
      executableResolution(process.platform === "darwin" ? "/bin/ps" : "ps", cwd, searchPath),
    ];
    const opaqueSsh = ssh?.native === false;
    const opaqueGit = git.some((command) => command?.native === false);
    const hasOpaqueCommand = commands.some((command) => command?.native === false);
    const environment = Object.entries(process.env)
      .filter(
        ([key, value]) =>
          runtimeEnvironment.test(key) &&
          (opaqueSsh || !sessionEnvironment.has(key)) &&
          // Broker Git queries read local metadata without prompting or taking optional locks.
          (opaqueGit || key !== "GIT_TERMINAL_PROMPT") &&
          (hasOpaqueCommand || key !== "GIT_OPTIONAL_LOCKS" || value !== "0") &&
          (key !== "NODE_OPTIONS" || value !== "") &&
          // Disabling Node's compile cache does not change loaded code; wrappers may read the flag.
          (hasOpaqueCommand || key !== "NODE_DISABLE_COMPILE_CACHE"),
      )
      .toSorted(([a], [b]) => a.localeCompare(b, "en"));
    return `v1:${hash(
      "sha256",
      JSON.stringify([
        loaded,
        getPiAgentDir(),
        getBrokerRuntimeDir(),
        commands,
        hasOpaqueCommand ? path : undefined,
        environment,
      ]),
    )}`;
  } catch {
    return undefined;
  }
}

export async function sealBrokerArtifact(): Promise<string | undefined> {
  return artifactWithRuntime(await artifactCallback("seal")?.());
}

export function runningBrokerArtifact(): string | undefined {
  return artifactWithRuntime(artifactCallback("current")?.());
}
