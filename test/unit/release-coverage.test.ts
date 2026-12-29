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
    author: { type: "Bot" },
    commit: {
      message: `chore(release): 1.0.1\n\n<!-- pi-npm-source: ${plan.releaseSource} -->`,
      verification: { verified: true },
    },
    parents: [{ sha: plan.releaseSource }],
    files: ["package.json", "package-lock.json", "CHANGELOG.md"].map((filename) => ({
      filename,
      status: "modified",
    })),
  };
  const pull = {
    merged_at: "2026-12-16T17:40:29Z",
    merge_commit_sha: plan.releaseSource,
    base: { ref: "main" },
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
    [`commits/${plan.sourceRef}?per_page=100&page=1`]: bump,
    [`commits/${plan.releaseSource}`]: { commit: { tree: { sha: receipt.testedTree } } },
    [`commits/${plan.releaseSource}/pulls?per_page=100`]: [pull],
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
  const removedSource = evidence();
  removedSource.bump.files.push({ filename: "src/index.ts", status: "removed" });
  assert.equal(removedSource.check().covered, false);
  const removedReadme = evidence();
  removedReadme.bump.files.push({ filename: "changelog.d/README.md", status: "removed" });
  assert.equal(removedReadme.check().covered, false);
  const addedFragment = evidence();
  addedFragment.bump.files.push({ filename: "changelog.d/new.md", status: "added" });
  assert.equal(addedFragment.check().covered, false);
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

  const pagedOffender = evidence();
  pagedOffender.bump.files = Array.from({ length: 100 }, (_, index) => ({
    filename: `changelog.d/item-${index}.md`,
    status: "removed",
  }));
  pagedOffender.routes[`commits/${plan.sourceRef}?per_page=100&page=2`] = {
    sha: plan.sourceRef,
    files: [{ filename: "src/index.ts", status: "modified" }],
  };
  assert.equal(pagedOffender.check().covered, false);

  const pagedClean = evidence();
  pagedClean.bump.files = Array.from({ length: 100 }, (_, index) => ({
    filename: `changelog.d/item-${index}.md`,
    status: "removed",
  }));
  pagedClean.routes[`commits/${plan.sourceRef}?per_page=100&page=2`] = {
    sha: plan.sourceRef,
    files: ["package.json", "package-lock.json", "CHANGELOG.md"].map((filename) => ({
      filename,
      status: "modified",
    })),
  };
  assert.equal(pagedClean.check().covered, true);

  const justBelowCap = evidence();
  const fullPage = Array.from({ length: 100 }, (_, index) => ({
    filename: `changelog.d/item-${index}.md`,
    status: "removed",
  }));
  justBelowCap.bump.files = fullPage;
  for (let page = 2; page <= 29; page += 1) {
    justBelowCap.routes[`commits/${plan.sourceRef}?per_page=100&page=${page}`] = {
      sha: plan.sourceRef,
      files: fullPage,
    };
  }
  justBelowCap.routes[`commits/${plan.sourceRef}?per_page=100&page=30`] = {
    sha: plan.sourceRef,
    files: fullPage.slice(0, 99),
  };
  assert.equal(justBelowCap.check().covered, true, "2999 bump files must be allowed");

  const atCap = evidence();
  atCap.bump.files = fullPage;
  for (let page = 2; page <= 30; page += 1) {
    atCap.routes[`commits/${plan.sourceRef}?per_page=100&page=${page}`] = {
      sha: plan.sourceRef,
      files: fullPage,
    };
  }
  atCap.routes[`commits/${plan.sourceRef}?per_page=100&page=31`] = {
    sha: plan.sourceRef,
    files: [],
  };
  assert.equal(
    atCap.check().covered,
    false,
    "3000 files cannot be distinguished from a silently truncated commit and must fail closed",
  );
});

nodeTest(
  "a batched daily release matches the bump parent's merged main PR tree and allows removed changelog.d fragments",
  () => {
    const parent = "a".repeat(40);
    const { bump, pull, receipt, routes, check } = evidence();
    bump.parents = [{ sha: parent }];
    bump.files.push({ filename: "changelog.d/fix-thing.md", status: "removed" });
    pull.merge_commit_sha = parent;
    routes[`commits/${parent}`] = { commit: { tree: { sha: receipt.testedTree } } };
    routes[`commits/${parent}/pulls?per_page=100`] = [pull];
    routes[`contents/package.json?ref=${parent}`] = { version: "1.0.0" };
    routes[`contents/package-lock.json?ref=${parent}`] = {
      version: "1.0.0",
      packages: { "": { version: "1.0.0" } },
    };
    const result = check();
    assert.equal(result.covered, true, result.reason);

    // Wrong pi-npm-source marker, non-Bot author, unverified commit, or non-main base must fail.
    bump.commit.message = `chore(release): 1.0.1\n\n<!-- pi-npm-source: ${"b".repeat(40)} -->`;
    assert.equal(check().covered, false);
    bump.commit.message = `chore(release): 1.0.1\n\n<!-- pi-npm-source: ${plan.releaseSource} -->`;
    bump.author.type = "User";
    assert.equal(check().covered, false);
    bump.author.type = "Bot";
    bump.commit.verification.verified = false;
    assert.equal(check().covered, false);
    bump.commit.verification.verified = true;
    pull.base.ref = "release";
    assert.equal(check().covered, false);
  },
);

nodeTest("a declared chord plugin manifest may bump only its top-level version", () => {
  const { bump, routes, check } = evidence();
  const packageAt = (version: string) => ({ version, chord: { plugins: ["roam"] } });
  routes[`contents/package.json?ref=${plan.releaseSource}`] = packageAt("1.0.0");
  routes[`contents/package.json?ref=${plan.sourceRef}`] = packageAt("1.0.1");
  const plugin = (version: string, extra: Record<string, unknown> = {}) => ({
    name: "fitchmultz.subagents",
    version,
    title: "Pi Subagents",
    ...extra,
  });
  const setPlugin = (before: unknown, after: unknown) => {
    routes[`contents/roam/plugin.json?ref=${plan.releaseSource}`] = before;
    routes[`contents/roam/plugin.json?ref=${plan.sourceRef}`] = after;
  };
  const untouched = evidence();
  untouched.routes[`contents/package.json?ref=${plan.releaseSource}`] = packageAt("1.0.0");
  untouched.routes[`contents/package.json?ref=${plan.sourceRef}`] = packageAt("1.0.1");
  assert.equal(
    untouched.check().covered,
    true,
    "an unmodified declared plugin manifest is not validated",
  );

  bump.files.push({ filename: "roam/plugin.json", status: "modified" });
  setPlugin(plugin("1.0.0"), plugin("1.0.1"));
  const declared = check();
  assert.equal(declared.covered, true, declared.reason);

  setPlugin(plugin("1.0.0"), plugin("1.0.1", { icon: "smart_toy" }));
  assert.equal(check().covered, false, "plugin fields beyond version must fail");
  setPlugin(plugin("1.0.0"), plugin("9.9.9"));
  assert.equal(check().covered, false, "plugin version must match the package bump");
  setPlugin(plugin("1.0.0"), plugin("1.0.1", { nested: { version: "1.0.0" } }));
  routes[`contents/roam/plugin.json?ref=${plan.releaseSource}`] = plugin("1.0.0");
  assert.equal(check().covered, false, "nested plugin fields must fail");
  setPlugin(plugin("1.0.0"), plugin("1.0.1"));
  routes[`contents/package.json?ref=${plan.releaseSource}`] = { version: "1.0.0" };
  routes[`contents/package.json?ref=${plan.sourceRef}`] = { version: "1.0.1" };
  assert.equal(check().covered, false, "undeclared plugin.json must fail");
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
