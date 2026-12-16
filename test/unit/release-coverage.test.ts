import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { releaseCoverage } from "../../.github/scripts/release-coverage.mjs";

const plan = {
  sourceRef: "1".repeat(40),
  releaseSource: "2".repeat(40),
  officialVersion: "1.10.0",
  forkRef: "3".repeat(40),
  automationRef: "4".repeat(40),
};

function evidence() {
  const receipt = {
    testedSha: "5".repeat(40),
    testedTree: "6".repeat(40),
    prHead: "7".repeat(40),
    prBase: "8".repeat(40),
    editorRef: "9".repeat(40),
    officialVersion: plan.officialVersion,
    forkRef: plan.forkRef,
    automationRef: plan.automationRef,
    lanes: [
      { os: "ubuntu-latest", host: "official" },
      { os: "ubuntu-latest", host: "fork" },
      { os: "macos-latest", host: "fork" },
    ],
  };
  const bump = {
    sha: plan.sourceRef,
    parents: [{ sha: plan.releaseSource }],
    files: ["package.json", "package-lock.json", "CHANGELOG.md"].map((filename) => ({
      filename,
      status: "modified",
    })),
  };
  const pull = {
    merged_at: "2026-12-16T17:40:29Z",
    merge_commit_sha: plan.releaseSource,
    head: { sha: receipt.prHead },
  };
  const run = {
    id: 123,
    path: ".github/workflows/pi-compatibility.yml",
    head_sha: receipt.prHead,
    event: "pull_request",
    conclusion: "success",
  };
  const routes: Record<string, unknown> = {
    [`commits/${plan.sourceRef}`]: bump,
    [`commits/${plan.releaseSource}`]: { commit: { tree: { sha: receipt.testedTree } } },
    [`commits/${plan.releaseSource}/pulls`]: [pull],
    "repos/fitchmultz/pi-apply-edits/commits/main": { sha: receipt.editorRef },
    [`actions/workflows/pi-compatibility.yml/runs?event=pull_request&status=success&head_sha=${receipt.prHead}`]:
      { workflow_runs: [run] },
  };
  for (const [ref, version] of [
    [plan.releaseSource, "1.0.0"],
    [plan.sourceRef, "1.0.1"],
  ] as const) {
    routes[`contents/package.json?ref=${ref}`] = { version };
    routes[`contents/package-lock.json?ref=${ref}`] = { version, packages: { "": { version } } };
  }
  const check = (
    readReceipt: (id: number) => unknown = (id) => (id === 123 ? receipt : undefined),
  ) => releaseCoverage(plan, (path) => routes[path], readReceipt);
  return { bump, pull, run, receipt, routes, check };
}

nodeTest(
  "a version-only follow-up reuses a successful PR merge tree, not its transient merge SHA",
  () => {
    const { check } = evidence();
    const result = check();
    assert.equal(result.covered, true, result.reason);
  },
);

nodeTest("extra parents, edits, and dependency changes require the full matrix", () => {
  const parent = evidence();
  parent.bump.parents.push({ sha: plan.forkRef });
  assert.equal(parent.check().covered, false);
  const files = evidence();
  files.bump.files.push({ filename: "src/index.ts", status: "modified" });
  assert.equal(files.check().covered, false);
  const manifest = evidence();
  manifest.routes[`contents/package.json?ref=${plan.sourceRef}`] = {
    version: "1.0.1",
    scripts: { build: "changed" },
  };
  assert.equal(manifest.check().covered, false);
  const lock = evidence();
  lock.routes[`contents/package-lock.json?ref=${plan.sourceRef}`] = {
    version: "1.0.1",
    packages: { "": { version: "1.0.1" }, other: { version: "2" } },
  };
  assert.equal(lock.check().covered, false);
});

nodeTest("only the merged PR and its successful compatibility run count", () => {
  const pr = evidence();
  pr.pull.merge_commit_sha = plan.forkRef;
  assert.equal(pr.check().covered, false);
  for (const key of ["event", "path", "conclusion", "head_sha"] as const) {
    const { run, check } = evidence();
    run[key] = "other";
    assert.equal(check().covered, false, key);
  }
});

nodeTest("missing or stale receipts fall back to the full matrix", () => {
  for (const key of [
    "testedTree",
    "prHead",
    "officialVersion",
    "editorRef",
    "forkRef",
    "automationRef",
  ] as const) {
    const { receipt, check } = evidence();
    receipt[key] = "0".repeat(40);
    assert.equal(check().covered, false, key);
  }
  const { receipt, check } = evidence();
  receipt.lanes.pop();
  assert.equal(check().covered, false);
  assert.equal(check(() => undefined).covered, false);
  assert.equal(
    check(() => {
      throw new Error("expired artifact");
    }).covered,
    false,
  );
  assert.equal(
    releaseCoverage(
      plan,
      () => {
        throw new Error("GitHub unavailable");
      },
      () => undefined,
    ).covered,
    false,
  );
});
