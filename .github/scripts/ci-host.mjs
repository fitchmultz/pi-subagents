import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isRecord } from "../../src/shared/unknown.ts";

/**
 * A host record as written by the release automation.
 * @typedef {{ flavor: string, directory: string, packageDir: string, packageDirs: Record<string, string>, version: string, provenance: Record<string, unknown>, index: string, cli: string, indexSha256: string, cliSha256: string, cohort: Record<string, string>, companions: Record<string, string>, runtimeLockSha256: string, runtimeGraphSha256: string }} HostRecord
 */
const {
  positionals: [flavor, target, automationArg, sourceArg],
  values: { phase, shard, help },
} = parseArgs({
  options: {
    phase: { type: "string" },
    shard: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
  allowPositionals: true,
});
if (help === true) {
  console.log(
    "Usage: node .github/scripts/ci-host.mjs official|fork VERSION|FORK_PACKAGE AUTOMATION SOURCE --phase smoke|tests|base|integration|sanity [--shard i/N]\nSet PI_COMPAT_TARBALL or PI_RELEASE_CANDIDATE; tests, base and integration require a prepared PI_EDITOR_RECEIPT_TEST_ROOT.\nFork runs expect PI_FORK_REF to match the fork artifact receipt ref when set; when unset the expected ref comes from receipt.json.",
  );
  process.exit(0);
}
assert.ok(
  phase === "smoke" ||
    phase === "tests" ||
    phase === "base" ||
    phase === "integration" ||
    phase === "sanity",
);
assert.ok(shard === undefined || phase === "tests" || phase === "integration");
assert.ok(
  flavor !== undefined &&
    ["official", "fork"].includes(flavor) &&
    target !== undefined &&
    automationArg !== undefined &&
    sourceArg !== undefined,
);
const automation = resolve(automationArg);
/** @type {{ isolatedEnvironment: (root: string) => NodeJS.ProcessEnv, stageSource: (source: string, destination: string) => void }} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { isolatedEnvironment, stageSource } = await import(
  pathToFileURL(join(automation, "scripts/workspace.mjs")).href
);
/** @type {{ prepareHost: (host: string, flavor: string, target: string, env: NodeJS.ProcessEnv) => Promise<HostRecord>, selectDevelopmentHost: (development: string, host: HostRecord, env: NodeJS.ProcessEnv) => Promise<HostRecord> }} */
// oxlint-disable-next-line typescript/no-unsafe-assignment -- QX-004: load the selected runtime artifact with its authoritative source contract.
const { prepareHost, selectDevelopmentHost } = await import(
  pathToFileURL(join(automation, "scripts/hosts.mjs")).href
);

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env: NodeJS.ProcessEnv, timeout?: number }} options
 */
function run(command, args, { cwd, env, timeout = 600_000 }) {
  execFileSync(command, args, { cwd, env, timeout, stdio: "inherit" });
}

/**
 * @param {HostRecord} host
 * @param {Record<string, unknown>} expected
 */
function assertOfficialProvenance(host, expected) {
  assert.ok(isRecord(expected["provenance"]));
  for (const key of ["version", "integrity", "tarball", "installer"]) {
    assert.ok(
      isDeepStrictEqual(host.provenance[key], expected["provenance"][key]),
      `Official host ${key} differs from the candidate`,
    );
  }
}

const root = mkdtempSync("/tmp/ps-ci-");
try {
  const env = isolatedEnvironment(root);
  const development = join(root, "development");
  stageSource(resolve(sourceArg), development);
  run("npm", ["ci", "--ignore-scripts"], { cwd: development, env });
  const forkTarget = flavor === "fork" ? resolve(target) : target;
  const host = await prepareHost(join(root, "host"), flavor, forkTarget, env);
  if (flavor === "fork") {
    /** @type {unknown} */
    const receipt = JSON.parse(readFileSync(join(forkTarget, "receipt.json"), "utf8"));
    assert.ok(isRecord(receipt) && typeof receipt["ref"] === "string");
    const expectedRef =
      process.env["PI_FORK_REF"] === undefined || process.env["PI_FORK_REF"] === ""
        ? receipt["ref"]
        : process.env["PI_FORK_REF"];
    assert.equal(host.provenance["ref"], expectedRef);
  }
  let tarball = process.env["PI_COMPAT_TARBALL"];
  if (process.env["PI_RELEASE_CANDIDATE"] !== undefined) {
    const candidate = resolve(process.env["PI_RELEASE_CANDIDATE"]);
    /** @type {unknown} */
    const release = JSON.parse(readFileSync(join(candidate, "release.json"), "utf8"));
    assert.ok(isRecord(release));
    const { filename, hosts } = release;
    assert.ok(typeof filename === "string" && isRecord(hosts));
    assert.ok(basename(filename) === filename, "Candidate filename must be local to the artifact");
    const expected = hosts[flavor];
    assert.ok(isRecord(expected), `Candidate did not record a ${flavor} host`);
    tarball = join(candidate, filename);
    if (flavor === "fork") {
      assert.deepEqual(
        host.provenance,
        expected["provenance"],
        "Fork host artifact differs from the candidate",
      );
    } else {
      assertOfficialProvenance(host, expected);
    }
    /** @type {(keyof HostRecord)[]} */
    const identityFields = [
      "version",
      "indexSha256",
      "cliSha256",
      "cohort",
      "companions",
      "runtimeLockSha256",
    ];
    for (const key of identityFields) {
      assert.deepEqual(host[key], expected[key], `Host ${key} differs from the candidate`);
    }
    // npm installs platform-specific optional dependencies; the recorded graph was prepared on Linux.
    if (process.platform === "linux") {
      assert.equal(
        host.runtimeGraphSha256,
        expected["runtimeGraphSha256"],
        "Linux host graph differs from the candidate",
      );
    }
  }
  assert.ok(tarball !== undefined, "A pre-built candidate tarball is required");
  const selected = await selectDevelopmentHost(development, host, env);
  const testEnv = {
    ...env,
    PI_COMPAT_HOST: flavor,
    PI_COMPAT_EXPECTED_VERSION: host.version,
    PI_COMPAT_EXPECTED_PACKAGE_DIR: selected.packageDir,
    PI_HOST_INDEX: selected.index,
    PI_HOST_CLI: selected.cli,
    PI_PACKAGE_DIR: selected.packageDir,
    PI_COMPAT_TARBALL: resolve(tarball),
  };
  console.log(
    JSON.stringify({
      qualification: flavor,
      phase,
      shard,
      version: host.version,
      provenance: host.provenance,
      runtimeGraphSha256: host.runtimeGraphSha256,
    }),
  );
  run("tar", ["-xzf", testEnv.PI_COMPAT_TARBALL, "--strip-components=1", "package/dist"], {
    cwd: development,
    env,
  });
  if (phase === "sanity") {
    run("npm", ["run", "smoke:package"], { cwd: development, env: testEnv });
  } else {
    /** @type {NodeJS.ProcessEnv} */
    const compatEnv = { ...testEnv };
    if (phase !== "smoke") {
      const editor = process.env["PI_EDITOR_RECEIPT_TEST_ROOT"];
      assert.ok(editor !== undefined, "CI must supply the frozen native editor receipt source");
      compatEnv["PI_EDITOR_RECEIPT_TEST_ROOT"] = resolve(editor);
      compatEnv["PI_EDITOR_RECEIPT_PREPARED"] = "1";
    }
    run(
      "npm",
      [
        "run",
        "check:compat",
        "--",
        "--phase",
        phase,
        ...(shard === undefined ? [] : ["--shard", shard]),
      ],
      {
        cwd: development,
        env: compatEnv,
        timeout: 1_650_000,
      },
    );
  }
  if (phase === "smoke" || phase === "base") {
    const consumer = join(root, "git-consumer");
    stageSource(resolve(sourceArg), consumer);
    run("npm", ["ci", "--omit=dev", "--legacy-peer-deps", "--ignore-scripts"], {
      cwd: consumer,
      env,
    });
    // Run only our Git install lifecycle. Compare every emitted file, including declarations.
    run("npm", ["run", "prepare", "--omit=dev"], { cwd: consumer, env });
    run("diff", ["-r", join(development, "dist"), join(consumer, "dist")], { cwd: consumer, env });
    assert.equal(
      existsSync(join(consumer, "node_modules/typescript")),
      false,
      "Production install retained TypeScript",
    );
    run(process.execPath, [join(development, "scripts/local-install-smoke.mjs")], {
      cwd: consumer,
      env: testEnv,
    });
    run(process.execPath, ["scripts/native-package-smoke.mjs", consumer, "--cli-only"], {
      cwd: development,
      env: testEnv,
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
