// Validate the graph prepared by the compatibility runner; never install a host here.
import assert from "node:assert/strict";
import { hash as sha256 } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";

const hostPackageJson = findPackageJSON("@earendil-works/pi-coding-agent", import.meta.url);
if (hostPackageJson === undefined) {
  throw new Error("Could not locate the installed pi-coding-agent package");
}
export const hostRoot = realpathSync(dirname(hostPackageJson));
export const hostIndex = join(hostRoot, "dist/index.js");
/** @type {unknown} */
const manifest = JSON.parse(readFileSync(join(hostRoot, "package.json"), "utf8"));
assert.ok(typeof manifest === "object" && manifest !== null);
assert.ok("version" in manifest && typeof manifest.version === "string");
assert.ok("bin" in manifest && typeof manifest.bin === "object" && manifest.bin !== null);
assert.ok("pi" in manifest.bin && typeof manifest.bin.pi === "string");
export const hostCli = realpathSync(join(hostRoot, manifest.bin.pi));
/** @type {[string, string][]} */
const expectedHostPaths = [
  ["PI_COMPAT_EXPECTED_PACKAGE_DIR", hostRoot],
  ["PI_HOST_INDEX", hostIndex],
  ["PI_HOST_CLI", hostCli],
];
for (const [name, actual] of expectedHostPaths) {
  const expected = process.env[name];
  if (expected !== undefined) {
    assert.equal(
      realpathSync(expected),
      realpathSync(actual),
      `${name} must select the installed graph`,
    );
  }
}
// Supported floor is independent of the npm development pin.
const version = semver.coerce(manifest.version);
assert.ok(
  version !== null && semver.gte(version, "1.9.0"),
  "Selected host is below the supported 1.9.0 floor",
);
const expectedVersion = process.env["PI_COMPAT_EXPECTED_VERSION"];
if (expectedVersion !== undefined) {
  assert.equal(manifest.version, expectedVersion);
}
assert.equal(
  realpathSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))),
  realpathSync(hostIndex),
);
const hash = (/** @type {string} */ path) => sha256("sha256", readFileSync(path), "hex");
console.log(
  JSON.stringify({
    host: process.env["PI_COMPAT_HOST"] ?? "local",
    version: manifest.version,
    node: process.version,
    hostRoot,
    hostIndex,
    hostCli,
    indexSha256: hash(hostIndex),
    cliSha256: hash(hostCli),
  }),
);
