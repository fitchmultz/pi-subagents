import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isRecord, isUnknownArray, recordAt } from "../../src/shared/unknown.ts";

/** @typedef {{sourceRef:string, releaseSource:string, officialVersion:string, forkRef:string, automationRef:string}} ReleasePlan */
/** @typedef {(path:string) => unknown} Lookup */

const sha = /^[0-9a-f]{40}$/;

/** @param {Lookup} api @param {string} ref */
function manifests(api, ref) {
  const pkg = api(`contents/package.json?ref=${ref}`);
  const lock = api(`contents/package-lock.json?ref=${ref}`);
  const root = recordAt(recordAt(lock, "packages"), "");
  assert.ok(isRecord(pkg) && isRecord(lock) && root && typeof pkg.version === "string");
  assert.ok(
    pkg.version === lock.version && pkg.version === root.version,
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

/** @param {Lookup} api @param {ReleasePlan} plan */
function verifyBump(api, { sourceRef, releaseSource }) {
  const bump = api(`commits/${sourceRef}`);
  assert.ok(
    isRecord(bump) &&
      bump.sha === sourceRef &&
      isUnknownArray(bump.parents) &&
      bump.parents.length === 1 &&
      recordAt(bump.parents, 0)?.sha === releaseSource,
    "Release source is not the sole parent",
  );
  assert.ok(
    isUnknownArray(bump.files) &&
      bump.files.length > 0 &&
      bump.files.every(
        (file) =>
          isRecord(file) &&
          file.status === "modified" &&
          typeof file.filename === "string" &&
          ["package.json", "package-lock.json", "CHANGELOG.md"].includes(file.filename),
      ),
    "Release changed files outside the version bump",
  );
  const before = manifests(api, releaseSource);
  const after = manifests(api, sourceRef);
  assert.notEqual(before.version, after.version, "No version bump");
  assert.ok(
    isDeepStrictEqual(before.manifest, after.manifest),
    "Package changed beyond its version",
  );
  assert.ok(isDeepStrictEqual(before.lock, after.lock), "Lockfile changed beyond its version");
}

/** @param {Lookup} api @param {string} releaseSource */
function mergedPR(api, releaseSource) {
  const source = api(`commits/${releaseSource}`);
  const tree = recordAt(recordAt(source, "commit"), "tree")?.sha;
  assert.ok(typeof tree === "string" && sha.test(tree), "Missing release tree");
  const pulls = api(`commits/${releaseSource}/pulls`);
  assert.ok(isUnknownArray(pulls));
  const pull = pulls
    .filter(isRecord)
    .find((pr) => pr.merge_commit_sha === releaseSource && typeof pr.merged_at === "string");
  const head = recordAt(pull, "head")?.sha;
  assert.ok(typeof head === "string" && sha.test(head), "No merged PR for release source");

  return { tree, head };
}

/** @param {Lookup} api @param {string} head */
function successfulRuns(api, head) {
  const runs = api(
    `actions/workflows/pi-compatibility.yml/runs?event=pull_request&status=success&head_sha=${head}`,
  );
  assert.ok(isRecord(runs) && isUnknownArray(runs.workflow_runs), "Missing workflow runs");

  return runs.workflow_runs
    .filter(isRecord)
    .filter(
      (run) =>
        run.head_sha === head &&
        run.event === "pull_request" &&
        run.conclusion === "success" &&
        run.path === ".github/workflows/pi-compatibility.yml",
    );
}

/** @param {unknown} receipt @param {Record<string,string>} expected */
function matches(receipt, expected) {
  if (!isRecord(receipt) || !isUnknownArray(receipt.lanes)) {
    return false;
  }
  if (
    !Object.entries(expected).every(([key, value]) => receipt[key] === value) ||
    ![receipt.testedSha, receipt.prBase].every((ref) => typeof ref === "string" && sha.test(ref))
  ) {
    return false;
  }
  const lanes = receipt.lanes.filter(isRecord);
  return (
    lanes.some((lane) => lane.os === "ubuntu-latest" && lane.host === "official") &&
    lanes.some((lane) => lane.os === "ubuntu-latest" && lane.host === "fork") &&
    lanes.some((lane) => lane.os === "macos-latest" && lane.host === "fork")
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
    verifyBump(api, plan);
    const { tree, head } = mergedPR(api, releaseSource);
    const editor = api("repos/fitchmultz/pi-apply-edits/commits/main");
    assert.ok(
      isRecord(editor) && typeof editor.sha === "string" && sha.test(editor.sha),
      "No current editor revision",
    );
    const expected = {
      prHead: head,
      testedTree: tree,
      officialVersion,
      forkRef,
      automationRef,
      editorRef: editor.sha,
    };
    for (const run of successfulRuns(api, head)) {
      if (typeof run.id !== "number") {
        continue;
      }
      let receipt;
      try {
        receipt = receiptFor(run.id);
      } catch {
        // An expired artifact does not rule out another successful run of this head.
        continue;
      }
      if (matches(receipt, expected)) {
        return { covered: true, reason: `PR run ${run.id} qualified the same tree and hosts` };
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
  assert.ok(process.env.GITHUB_REPOSITORY !== undefined);
  const route = path.startsWith("repos/") ? path : `repos/${process.env.GITHUB_REPOSITORY}/${path}`;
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
      sourceRef: process.env.SOURCE_REF ?? "",
      releaseSource: process.env.RELEASE_SOURCE ?? "",
      officialVersion: process.env.OFFICIAL_VERSION ?? "",
      forkRef: process.env.FORK_REF ?? "",
      automationRef: process.env.AUTOMATION_REF ?? "",
    },
    lookup,
    downloadReceipt,
  );
  console.log(JSON.stringify(result));
}
