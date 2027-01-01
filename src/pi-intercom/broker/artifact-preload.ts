// Launched from the emitted bytes as a data URL, so the recorder itself is
// included in the proof even though it runs before the loader hooks.
import { createHash, hash } from "node:crypto";
import { createReadStream, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

function runtimeProof(): void {
  const entry = process.argv[1];
  if (entry === undefined || process.execArgv.length !== 1) {
    return;
  }
  const realEntry = realpathSync(entry);
  const root = resolve(dirname(realEntry), "../../..");
  const cwd = process.cwd();
  const searchPath = process.env["PATH"];
  const rootCwd = cwd === root && searchPath?.split(delimiter).every(isAbsolute) === true;
  const environment = Object.entries(process.env)
    .filter(([key]) =>
      /^(?:HOME|LOGNAME|USER|PATH|SHELL|PREFIX|TMP(?:DIR)?|TEMP|TZ|LANG(?:UAGE)?|LC_.+|SSH_.+|GIT_.+|NODE_.+|LD_.+|DYLD_.+|XDG_CONFIG_HOME|PI_CODING_AGENT_DIR|PI_INTERCOM_RUNTIME_DIR)$/.test(
        key,
      ),
    )
    .toSorted(([a], [b]) => a.localeCompare(b, "en"));
  const rows = new Set<string>();
  const scopes = new Set<string>();
  const resolvedFiles = new Set<string>();
  const loadedFiles = new Set<string>();
  let sealed = false;
  let complete = true;
  let digest: string | undefined;

  function logical(pathname: string): string {
    const local = relative(root, pathname);
    return isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`)
      ? `file:${pathname}`
      : `package:${local}`;
  }

  function moduleId(id: string | undefined): string | undefined {
    if (id?.startsWith("file:") !== true) {
      return id !== undefined && isAbsolute(id) ? logical(id) : id;
    }
    const url = new URL(id);
    return `${logical(fileURLToPath(url))}${url.search}${url.hash}`;
  }

  function observe(row: unknown): void {
    const value = JSON.stringify(row);
    if (!sealed) {
      rows.add(value);
    } else if (!rows.has(value)) {
      complete = false;
    }
  }

  function observeScopes(pathname: string): void {
    for (let dir = dirname(pathname); !scopes.has(dir); dir = dirname(dir)) {
      scopes.add(dir);
      const path = join(dir, "package.json");
      const text = readFileSyncOptional(path);
      if (text !== undefined) {
        observe(["scope", logical(path), hash("sha256", text)]);
      }
      if (dir === root || dir === dirname(dir)) {
        break;
      }
    }
  }

  registerHooks({
    resolve(specifier, context, next) {
      const outcome = next(specifier, context);
      try {
        if (!sealed && outcome.url.startsWith("file:")) {
          resolvedFiles.add(outcome.url);
        }
        observe([
          "resolve",
          moduleId(context.parentURL),
          moduleId(specifier),
          context.conditions,
          context.importAttributes,
          moduleId(outcome.url),
          outcome.format,
        ]);
      } catch {
        complete = false;
      }
      return outcome;
    },
    load(url, context, next) {
      const outcome = next(url, context);
      try {
        if (url.startsWith("file:") && outcome.source !== undefined) {
          const data =
            outcome.source instanceof ArrayBuffer ? new Uint8Array(outcome.source) : outcome.source;
          observe(["load", moduleId(url), outcome.format ?? context.format, hash("sha256", data)]);
          if (!sealed) {
            loadedFiles.add(url);
            observeScopes(fileURLToPath(url));
          }
        } else if (!url.startsWith("node:")) {
          complete = false;
        }
      } catch {
        complete = false;
      }
      return outcome;
    },
  });

  // Stream the executable rather than holding the Node binary in memory.
  // On Linux, the proc link is the running image, even after path replacement.
  const image =
    process.platform === "linux" || process.platform === "android"
      ? "/proc/self/exe"
      : process.execPath;
  const executable = createHash("sha256");
  const input = createReadStream(image);
  const binary = new Promise<string | undefined>((done) => {
    input.on("data", (chunk: Buffer | string) => executable.update(chunk));
    input.once("error", () => done(undefined));
    input.once("end", () => done(executable.digest("hex")));
  });

  Object.defineProperty(globalThis, Symbol.for("@fitchmultz/pi-subagents/broker-artifact"), {
    value: {
      current: () => (complete ? digest : undefined),
      seal: async () => {
        sealed = true;
        complete &&= [...loadedFiles].some((url) => fileURLToPath(url) === realEntry);
        complete &&= [...resolvedFiles].every((url) => loadedFiles.has(url));
        const binaryDigest = await binary;
        if (complete && binaryDigest !== undefined) {
          digest = `v1:${hash(
            "sha256",
            JSON.stringify([
              binaryDigest,
              process.execPath,
              process.versions,
              process.platform,
              process.arch,
              process.execArgv,
              rootCwd ? ["package"] : ["cwd", cwd],
              environment,
              [...rows].sort(),
            ]),
          )}`;
        }
        return complete ? digest : undefined;
      },
    },
  });
}

function readFileSyncOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

try {
  runtimeProof();
} catch {
  // Unavailable evidence must not prevent a normal broker from starting.
}
