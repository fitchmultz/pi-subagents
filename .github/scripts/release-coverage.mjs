import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, matchesGlob, normalize } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord, isUnknownArray, recordAt } from "../../src/shared/unknown.ts";

/** @typedef {{sourceRef:string, releaseSource:string, officialVersion:string, forkRef:string, automationRef:string}} ReleasePlan */
/** @typedef {(path:string) => unknown} Lookup */

const sha = /^[0-9a-f]{40}$/;
const releaseSubject = /^chore\(release\): \S+(?: \(#\d+\))?(?:\r?\n|$)/;
const sourceMarker = /^<!-- pi-npm-source: ([0-9a-f]{40}) -->$/m;
const COMMIT_FILES_PER_PAGE = 100;
const MAX_COMMIT_FILES = 3000;

/** @param {Lookup} api @param {string} ref */
function manifests(api, ref) {
  const pkg = api(`contents/package.json?ref=${ref}`);
  const lock = api(`contents/package-lock.json?ref=${ref}`);
  const root = recordAt(recordAt(lock, "packages"), "");
  assert.ok(isRecord(pkg) && isRecord(lock) && root && typeof pkg["version"] === "string");
  assert.ok(
    pkg["version"] === lock["version"] && pkg["version"] === root["version"],
    "Inconsistent package versions",
  );
  const { version, ...manifest } = pkg;
  // The top-level lock and root package are the only lock entries the release bot updates.
  return {
    version,
    manifest,
    lock: {
      ...lock,
      version: null,
      packages: { ...recordAt(lock, "packages"), "": { ...root, version: null } },
    },
  };
}

/** @param {unknown} bump @param {string} releaseSource */
function verifyBumpSignature(bump, releaseSource) {
  const commit = recordAt(bump, "commit");
  const message = typeof commit?.["message"] === "string" ? commit["message"] : "";
  assert.ok(
    releaseSubject.test(message) &&
      sourceMarker.exec(message)?.[1] === releaseSource &&
      recordAt(bump, "author")?.["type"] === "Bot" &&
      recordAt(commit, "verification")?.["verified"] === true,
    "Not a verified version-only commit for this release source",
  );
}

/** @param {unknown} bump @param {string} sourceRef @param {string} releaseSource @returns {string} */
function verifyBumpMetadata(bump, sourceRef, releaseSource) {
  assert.ok(isRecord(bump) && bump["sha"] === sourceRef, "Unexpected bump commit SHA");
  assert.ok(
    isUnknownArray(bump["parents"]) && bump["parents"].length === 1,
    "Bump commit does not have a single valid parent",
  );
  const parent = recordAt(bump["parents"], 0)?.["sha"];
  assert.ok(typeof parent === "string" && sha.test(parent), "Invalid bump parent SHA");
  verifyBumpSignature(bump, releaseSource);
  return parent;
}

/** @param {unknown} file @param {readonly string[]} patterns */
function isBumpFile(file, patterns) {
  if (!isRecord(file) || typeof file["filename"] !== "string") {
    return false;
  }
  if (file["status"] === "modified") {
    return (
      ["package.json", "package-lock.json", "CHANGELOG.md"].includes(file["filename"]) ||
      isDeclaredPluginFile(file["filename"], patterns)
    );
  }
  return (
    file["status"] === "removed" &&
    /^changelog\.d\/[^/]+\.md$/.test(file["filename"]) &&
    !/^changelog\.d\/readme\.md$/i.test(file["filename"])
  );
}

/** @param {unknown} manifest @returns {string[]} */
function pluginPatterns(manifest) {
  const plugins = recordAt(manifest, "chord")?.["plugins"];
  if (!isUnknownArray(plugins)) {
    return [];
  }
  return plugins.flatMap((entry) =>
    typeof entry === "string" &&
    entry !== "" &&
    !isAbsolute(entry) &&
    !entry.split("/").includes("..")
      ? [normalize(entry).replace(/\/$/, "")]
      : [],
  );
}

/** @param {string} filename @param {readonly string[]} patterns */
function isDeclaredPluginFile(filename, patterns) {
  if (basename(filename) !== "plugin.json") {
    return false;
  }
  const directory = dirname(filename);
  return patterns.some((pattern) =>
    /[*?]/.test(pattern) ? matchesGlob(directory, pattern) : directory === pattern,
  );
}

/** @param {Lookup} api @param {string} sourceRef @param {unknown} firstPage @param {readonly string[]} patterns */
function verifyAllBumpFiles(api, sourceRef, firstPage, patterns) {
  let current = firstPage;
  let page = 1;
  let totalFiles = 0;
  /** @type {string[]} */
  const changed = [];
  for (;;) {
    assert.ok(isRecord(current) && current["sha"] === sourceRef, "Unexpected bump commit SHA");
    assert.ok(
      isUnknownArray(current["files"]) &&
        current["files"].every((file) => isBumpFile(file, patterns)),
      "Release changed files outside the version bump",
    );
    totalFiles += current["files"].length;
    for (const file of current["files"]) {
      if (isRecord(file) && typeof file["filename"] === "string") {
        changed.push(file["filename"]);
      }
    }
    // GitHub's REST commit API silently truncates files[] at 3,000 entries, so reaching 3,000
    // cannot distinguish a complete listing from a truncated commit with uninspected edits.
    assert.ok(
      totalFiles < MAX_COMMIT_FILES,
      "Release commit file listing reached GitHub's 3000-file cap",
    );
    if (current["files"].length < COMMIT_FILES_PER_PAGE) {
      break;
    }
    page += 1;
    current = api(`commits/${sourceRef}?per_page=${COMMIT_FILES_PER_PAGE}&page=${page}`);
  }
  assert.ok(totalFiles > 0, "Release changed files outside the version bump");
  return changed;
}

/** @param {Lookup} api @param {string} parent @param {string} sourceRef @param {string} version @param {readonly string[]} patterns @param {readonly string[]} changed */
function verifyPlugins(api, parent, sourceRef, version, patterns, changed) {
  const files = [...new Set(changed.filter((file) => isDeclaredPluginFile(file, patterns)))].sort();
  for (const file of files) {
    const before = parsePlugin(api(`contents/${file}?ref=${parent}`), `${file} at ${parent}`);
    const after = parsePlugin(api(`contents/${file}?ref=${sourceRef}`), `${file} at ${sourceRef}`);
    assert.ok(after.version === version, `${file} version must match the package bump`);
    assert.ok(isDeepStrictEqual(before.rest, after.rest), `${file} changed beyond its version`);
  }
}

/** @param {unknown} raw @param {string} label */
function parsePlugin(raw, label) {
  assert.ok(isRecord(raw) && typeof raw["version"] === "string", `Invalid ${label}`);
  const { version, ...rest } = raw;
  return { version, rest };
}

// A batch of merged PRs can point pi-npm-source at the first change. The tree
// actually packaged by the versioner is always the bump's immediate parent.
/** @param {Lookup} api @param {ReleasePlan} plan @returns {string} */
function verifyBump(api, { sourceRef, releaseSource }) {
  const bump = api(`commits/${sourceRef}?per_page=${COMMIT_FILES_PER_PAGE}&page=1`);
  const parent = verifyBumpMetadata(bump, sourceRef, releaseSource);
  const before = manifests(api, parent);
  const after = manifests(api, sourceRef);
  assert.notEqual(before.version, after.version, "No version bump");
  assert.ok(
    isDeepStrictEqual(before.manifest, after.manifest),
    "Package changed beyond its version",
  );
  assert.ok(isDeepStrictEqual(before.lock, after.lock), "Lockfile changed beyond its version");
  const patterns = pluginPatterns(after.manifest);
  const changed = verifyAllBumpFiles(api, sourceRef, bump, patterns);
  verifyPlugins(api, parent, sourceRef, after.version, patterns, changed);
  return parent;
}

/** @param {Lookup} api @param {string} parent */
function mergedPR(api, parent) {
  const source = api(`commits/${parent}`);
  const tree = recordAt(recordAt(source, "commit"), "tree")?.["sha"];
  assert.ok(typeof tree === "string" && sha.test(tree), "Missing release tree");
  const pulls = api(`commits/${parent}/pulls?per_page=100`);
  assert.ok(isUnknownArray(pulls));
  const pull = pulls
    .filter(isRecord)
    .find(
      (pr) =>
        pr["merge_commit_sha"] === parent &&
        typeof pr["merged_at"] === "string" &&
        recordAt(pr, "base")?.["ref"] === "main",
    );
  const head = recordAt(pull, "head")?.["sha"];
  assert.ok(typeof head === "string" && sha.test(head), "No merged main PR for the bump parent");

  return { tree, head };
}

/** @param {Lookup} api @param {string} head */
function successfulRuns(api, head) {
  const runs = api(
    `actions/workflows/pi-compatibility.yml/runs?event=pull_request&status=success&head_sha=${head}`,
  );
  assert.ok(isRecord(runs) && isUnknownArray(runs["workflow_runs"]), "Missing workflow runs");

  return runs["workflow_runs"]
    .filter(isRecord)
    .filter(
      (run) =>
        run["head_sha"] === head &&
        run["event"] === "pull_request" &&
        run["conclusion"] === "success" &&
        run["path"] === ".github/workflows/pi-compatibility.yml",
    );
}

/** @param {unknown} receipt @param {Record<string,string>} expected */
function matches(receipt, expected) {
  if (!isRecord(receipt) || !isUnknownArray(receipt["lanes"])) {
    return false;
  }
  if (
    !Object.entries(expected).every(([key, value]) => receipt[key] === value) ||
    ![receipt["testedSha"], receipt["prBase"]].every(
      (ref) => typeof ref === "string" && sha.test(ref),
    )
  ) {
    return false;
  }
  const lanes = receipt["lanes"].filter(isRecord);
  return (
    lanes.some((lane) => lane["os"] === "ubuntu-latest" && lane["host"] === "official") &&
    lanes.some((lane) => lane["os"] === "ubuntu-latest" && lane["host"] === "fork") &&
    lanes.some((lane) => lane["os"] === "macos-latest" && lane["host"] === "fork")
  );
}

/**
 * @param {ReleasePlan} plan
 * @param {Lookup} api
 * @param {(id:number) => unknown} receiptFor
 * @returns {{covered:boolean,reason:string}}
 */
export function releaseCoverage(plan, api, receiptFor) {
  try {
    const { sourceRef, releaseSource, officialVersion, forkRef, automationRef } = plan;
    for (const ref of [sourceRef, releaseSource, forkRef, automationRef]) {
      assert.match(ref, sha);
    }
    assert.match(officialVersion, /^\d+\.\d+\.\d+$/);
    const parent = verifyBump(api, plan);
    const { tree, head } = mergedPR(api, parent);
    const editor = api("repos/fitchmultz/pi-apply-edits/commits/main");
    assert.ok(
      isRecord(editor) && typeof editor["sha"] === "string" && sha.test(editor["sha"]),
      "No current editor revision",
    );
    const expected = {
      prHead: head,
      testedTree: tree,
      officialVersion,
      forkRef,
      automationRef,
      editorRef: editor["sha"],
    };
    for (const run of successfulRuns(api, head)) {
      if (typeof run["id"] !== "number") {
        continue;
      }
      let receipt;
      try {
        receipt = receiptFor(run["id"]);
      } catch {
        // An expired artifact does not rule out another successful run of this head.
        continue;
      }
      if (matches(receipt, expected)) {
        return { covered: true, reason: `PR run ${run["id"]} qualified the same tree and hosts` };
      }
    }
    return { covered: false, reason: "No matching, retained PR qualification receipt" };
  } catch (error) {
    return {
      covered: false,
      reason:
        error instanceof assert.AssertionError
          ? error.message
          : "Qualification evidence unavailable",
    };
  }
}

/** @param {string} path @returns {unknown} */
function lookup(path) {
  assert.ok(process.env["GITHUB_REPOSITORY"] !== undefined);
  const route = path.startsWith("repos/")
    ? path
    : `repos/${process.env["GITHUB_REPOSITORY"]}/${path}`;
  return JSON.parse(
    execFileSync("gh", ["api", route, "-H", "Accept: application/vnd.github.raw+json"], {
      encoding: "utf8",
    }),
  );
}

/** @param {number} id @returns {unknown} */
function downloadReceipt(id) {
  const directory = mkdtempSync(join(tmpdir(), "ps-coverage-"));
  try {
    execFileSync(
      "gh",
      ["run", "download", String(id), "--name", "qualification-receipt", "--dir", directory],
      { stdio: "pipe" },
    );
    return JSON.parse(readFileSync(join(directory, "qualification-receipt.json"), "utf8"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const result = releaseCoverage(
    {
      sourceRef: process.env["SOURCE_REF"] ?? "",
      releaseSource: process.env["RELEASE_SOURCE"] ?? "",
      officialVersion: process.env["OFFICIAL_VERSION"] ?? "",
      forkRef: process.env["FORK_REF"] ?? "",
      automationRef: process.env["AUTOMATION_REF"] ?? "",
    },
    lookup,
    downloadReceipt,
  );
  console.log(JSON.stringify(result));
}
