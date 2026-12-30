import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { hasErrorCode, isRecord } from "../shared/unknown.ts";
import { isBrokerVersion, readCommitMarker } from "./broker/version.ts";

const PACKAGE_NAME = "@fitchmultz/pi-subagents";
const PACKAGE_DIR = `node_modules/${PACKAGE_NAME}`;
const ENTRY = "dist/pi-intercom/bridge.js";
const releases = join(homedir(), ".pi/intercom-bridge-releases");

export interface BridgeRelease {
  script: string;
  release_dir: string;
  version: string | null;
  commit: string | null;
}

export function bridgeScript(args: readonly string[]): string | undefined {
  return args.find((arg) => arg.endsWith(`/${ENTRY}`));
}

// The old LaunchAgent can outlive a damaged or missing release. Only a newly
// staged candidate must prove both fields before we can point launchd at it.
export function bridgeRelease(script: string): BridgeRelease {
  const root = resolve(dirname(script), "../..");
  const release_dir = root.endsWith(`/${PACKAGE_DIR}`) ? resolve(root, "../../..") : dirname(root);
  const release: BridgeRelease = { script, release_dir, version: null, commit: null };
  try {
    release.commit = readCommitMarker(release_dir) ?? null;
    const manifest: unknown = JSON.parse(fs.readFileSync(join(root, "package.json"), "utf8"));
    if (
      isRecord(manifest) &&
      manifest["name"] === PACKAGE_NAME &&
      isBrokerVersion(manifest["version"])
    ) {
      release.version = manifest["version"];
    }
  } catch {
    // Preserve whatever provenance is still readable for a repair or audit.
  }
  return release;
}

// Node's recursive readdir can descend into directory symlinks. Never chmod their targets.
function* entries(root: string): Generator<fs.Dirent> {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      yield* entries(join(root, entry.name));
    }
    yield entry;
  }
}

function removeRelease(root: string): void {
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() !== true) {
    return;
  }
  fs.chmodSync(root, 0o700);
  for (const entry of entries(root)) {
    if (entry.isDirectory()) {
      fs.chmodSync(join(entry.parentPath, entry.name), 0o700);
    }
  }
  fs.rmSync(root, { recursive: true });
}

function makeReadOnly(root: string): void {
  for (const entry of entries(root)) {
    if (!entry.isSymbolicLink()) {
      const path = join(entry.parentPath, entry.name);
      fs.chmodSync(
        path,
        entry.isDirectory() || (fs.statSync(path).mode & 0o111) !== 0 ? 0o500 : 0o400,
      );
    }
  }
  fs.chmodSync(root, 0o500);
}

type Pin = { version: string; commit: string };

export function verifyRelease(root: string, pin: Pin, node: string): BridgeRelease {
  if (!fs.lstatSync(root).isDirectory()) {
    throw new Error(`Not a bridge release directory: ${root}`);
  }
  const resolved = fs.realpathSync(root);
  for (const entry of entries(root)) {
    if (entry.isSymbolicLink()) {
      const path = join(entry.parentPath, entry.name);
      if (!fs.realpathSync(path).startsWith(resolved + sep)) {
        throw new Error(`Bridge release symlink points outside ${root}: ${path}`);
      }
    }
  }
  const cwd = join(root, PACKAGE_DIR);
  const script = join(cwd, ENTRY);
  const release = bridgeRelease(script);
  if (
    release.version !== pin.version ||
    release.commit !== pin.commit ||
    !fs.statSync(script).isFile()
  ) {
    throw new Error(`Unexpected Intercom bridge build in ${root}.`);
  }
  execFileSync(node, [script, "--help"], { cwd, stdio: "pipe", timeout: 15_000 });
  return release;
}

const copyOptions = { recursive: true, verbatimSymlinks: true };

function* dependencies(pkg: string) {
  const manifest = join(pkg, "package.json");
  const data: unknown = JSON.parse(fs.readFileSync(manifest, "utf8"));
  if (!isRecord(data) || !isRecord(data["dependencies"])) {
    return;
  }
  const from = createRequire(manifest);
  for (const name of Object.keys(data["dependencies"])) {
    // Respect Node's lookup order even when exports hides the package.json subpath.
    const modules = from.resolve
      .paths(name)
      ?.find((dir) => fs.existsSync(join(dir, name, "package.json")));
    if (modules === undefined) {
      throw new Error(`Cannot locate dependency ${name} from ${manifest}.`);
    }
    yield { name, path: join(modules, name) };
  }
}

function copyHoistedDependencies(source: string, root: string): void {
  // Each copied tree already contains its nested versions. Only fill in ancestors
  // outside those trees, never the consuming project's entire node_modules.
  const packages = new Set([source]);
  for (const pkg of packages) {
    for (const { name, path } of dependencies(pkg)) {
      const realPath = fs.realpathSync(path);
      if (packages.has(realPath)) {
        continue;
      }
      if (![...packages].some((parent) => path.startsWith(join(parent, "node_modules") + sep))) {
        fs.cpSync(realPath, join(root, "node_modules", name), copyOptions);
      }
      packages.add(realPath);
    }
  }
}

function copyPackage(root: string, commit: string): void {
  const source = resolve(import.meta.dirname, "../..");
  const dest = join(root, PACKAGE_DIR);
  fs.mkdirSync(dest, { recursive: true });
  for (const name of ["package.json", "dist", "node_modules"]) {
    const path = join(source, name);
    if (name !== "node_modules" || fs.lstatSync(path, { throwIfNoEntry: false })) {
      fs.cpSync(path, join(dest, name), copyOptions);
    }
  }
  copyHoistedDependencies(source, root);
  fs.writeFileSync(join(root, ".git-commit"), `${commit}\n`);
}

function retireDamaged(root: string, damaged: fs.Stats | undefined): string | undefined {
  if (!damaged) {
    return;
  }
  const current = fs.lstatSync(root, { throwIfNoEntry: false });
  if (current?.ino !== damaged.ino || current.dev !== damaged.dev) {
    return; // Another activation may already have replaced the damaged directory.
  }
  // Leave the old tree intact for any open readers and normal release pruning.
  const prior = `${root}.damaged-${randomUUID()}`;
  fs.renameSync(root, prior);
  return prior;
}

function fsyncPath(path: string, directory: boolean): void {
  const flags =
    fs.constants.O_RDONLY |
    fs.constants.O_NOFOLLOW |
    (directory ? fs.constants.O_DIRECTORY : fs.constants.O_NONBLOCK);
  const fd = fs.openSync(path, flags);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncTree(root: string): void {
  for (const entry of entries(root)) {
    if (entry.isFile() || entry.isDirectory()) {
      fsyncPath(join(entry.parentPath, entry.name), entry.isDirectory());
    }
  }
  fsyncPath(root, true);
}

function publishRelease(root: string, pin: Pin, node: string, damaged: fs.Stats | undefined): void {
  const staging = fs.mkdtempSync(join(releases, `.stage-${process.pid}-`));
  try {
    copyPackage(staging, pin.commit);
    verifyRelease(staging, pin, node);
    makeReadOnly(staging);
    fsyncTree(staging);
    const prior = retireDamaged(root, damaged);
    try {
      fs.renameSync(staging, root);
      fsyncPath(releases, true);
    } catch (error) {
      // A concurrent activation may have published the same immutable release.
      if (fs.existsSync(root)) {
        verifyRelease(root, pin, node);
        fsyncPath(releases, true);
        return;
      }
      if (prior !== undefined) {
        fs.renameSync(prior, root);
        fsyncPath(releases, true);
      }
      throw error;
    }
  } finally {
    removeRelease(staging);
  }
}

export function stageBridge(pin: Pin, node: string): BridgeRelease {
  const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
  const root = join(releases, `git-${pin.version}-${pin.commit}-${day}`);
  const script = join(root, PACKAGE_DIR, ENTRY);
  fs.mkdirSync(releases, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(releases).isDirectory()) {
    throw new Error(`Invalid bridge releases directory: ${releases}`);
  }
  fs.chmodSync(releases, 0o700);
  const release = { ...pin, script, release_dir: root };
  const existing = fs.lstatSync(root, { throwIfNoEntry: false });
  if (existing) {
    try {
      verifyRelease(root, pin, node);
      return release;
    } catch (error) {
      if (!existing.isDirectory()) {
        throw error;
      }
    }
  }
  publishRelease(root, pin, node, existing);
  return release;
}

function processReferences(): { paths: string; pids: Set<number> } | undefined {
  // Never delete on incomplete process evidence. argv can be the only reference to a JS file.
  const options = {
    encoding: "utf8",
    stdio: "pipe",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  } as const;
  const processes = execFileSync("ps", ["-Aww", "-o", "pid=,command="], options);
  const files = execFileSync(
    "lsof",
    ["-nP", "-w", "-b", "-l", "-u", String(process.getuid?.()), "-Fpn"],
    options,
  );
  if (processes.trim() === "" || files.trim() === "") {
    return;
  }
  const pids = new Set(
    Array.from(processes.matchAll(/^[ \t]*(\d+)\s/gm), (match) => Number(match[1])),
  );
  return { paths: `${processes}\n${files}`, pids };
}

function pruneUnreferenced(path: string, references: string): boolean {
  try {
    if (references.includes(path) || references.includes(fs.realpathSync(path))) {
      return false;
    }
    removeRelease(path);
    return true;
  } catch (error) {
    // Another activation may already have pruned or published this stage.
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

export function pruneBridgeReleases(active: string): number {
  if (
    dirname(active) !== releases ||
    !fs.lstatSync(releases).isDirectory() ||
    !fs.lstatSync(active).isDirectory()
  ) {
    return 0;
  }
  const directories = fs
    .readdirSync(releases, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && join(releases, entry.name) !== active);
  const damaged = directories
    .filter((entry) => entry.name.includes(".damaged-"))
    .map((entry) => join(releases, entry.name));
  const old = directories
    .filter(
      (entry) => !entry.name.includes(".damaged-") && /^(git|published|npm)-/.test(entry.name),
    )
    .flatMap((entry) => {
      const path = join(releases, entry.name);
      const stat = fs.lstatSync(path, { throwIfNoEntry: false });
      return stat !== undefined && stat.isDirectory() ? [{ path, time: stat.mtimeMs }] : [];
    })
    .sort((a, b) => b.time - a.time)
    .slice(3)
    .map(({ path }) => path);
  const stages = directories.flatMap<{ path: string; pid?: number }>((entry) => {
    if (!entry.name.startsWith(".stage-")) {
      return [];
    }
    const path = join(releases, entry.name);
    const owner = /^\.stage-(\d+)-/.exec(entry.name);
    if (owner) {
      return [{ path, pid: Number(owner[1]) }];
    }
    // Older publishers did not record their PID. Give those stages a full release day.
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    return stat && Date.now() - stat.mtimeMs > 86_400_000 ? [{ path }] : [];
  });
  const references =
    old.length === 0 && damaged.length === 0 && stages.length === 0
      ? undefined
      : processReferences();
  if (references === undefined) {
    return 0;
  }
  old.push(...damaged);
  for (const { path, pid } of stages) {
    if (pid === undefined || !references.pids.has(pid)) {
      old.push(path);
    }
  }
  return old.filter((path) => pruneUnreferenced(path, references.paths)).length;
}
