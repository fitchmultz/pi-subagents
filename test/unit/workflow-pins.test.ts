import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";

nodeTest("workflow pins match repository names without folding workflow paths or SHAs", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "workflow-pins-"));
  const workflows = join(fixture.path, ".github", "workflows");
  mkdirSync(workflows, { recursive: true });
  mkdirSync(join(fixture.path, "scripts"));
  const script = fileURLToPath(new URL("../../scripts/check-workflow-pins.mjs", import.meta.url));
  const sha = "a".repeat(40);
  const checkout = "c".repeat(40);
  const check = (planPath: string, planSha = sha, downstreamSha = sha) => {
    writeFileSync(
      join(workflows, "pins.yml"),
      `on: push
jobs:
  anchor:
    uses: fitchmultz/.github/.github/workflows/resolve-hosts.yml@${sha}
  plan:
    uses: FitchMultz/.GitHub/.github/workflows/${planPath}@${planSha}
  bump:
    uses: FitchMultz/.GitHub/.github/workflows/npm-release-bump.yml@${downstreamSha}
  checks:
    uses: ./.github/workflows/pi-compatibility.yml
    with:
      AUTOMATION-REF: ${downstreamSha}
  checkout:
    needs: plan
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${checkout}
        with:
          repository: fitchmultz/.github
          ref: \${{ needs.plan.outputs.automation-ref }}
      - uses: Actions/Checkout@${checkout}
        with:
          Repository: " FitchMultz/.GitHub "
          Ref: ${downstreamSha}
`,
    );
    return spawnSync(process.execPath, [script], { cwd: fixture.path, encoding: "utf8" });
  };

  const aligned = check("npm-release-plan.yml");
  assert.equal(aligned.status, 0, aligned.stderr);

  const drifted = check("Npm-release-plan.yml", sha, "b".repeat(40));
  assert.equal(drifted.status, 1, drifted.stderr);
  assert.match(drifted.stderr, /jobs\.bump\.uses: .*pin must match/u);
  assert.match(drifted.stderr, /jobs\.checks\.with\.automation-ref: .*pin must match/u);
  assert.match(drifted.stderr, /jobs\.checkout\.steps\[1\]\.with\.ref: .*pin must match/u);
  assert.match(drifted.stderr, /jobs\.checkout\.steps\[0\]\.with\.ref: .*resolved automation-ref/u);

  const uppercase = check("npm-release-plan.yml", sha.toUpperCase());
  assert.equal(uppercase.status, 1, uppercase.stderr);
  assert.match(uppercase.stderr, /jobs\.plan\.uses: .*lowercase commit SHA/u);
  assert.match(
    uppercase.stderr,
    /jobs\.checkout\.steps\[0\]\.with\.ref: .*resolved automation-ref/u,
  );
});
