import { contentText } from "./harness.mjs";
import { SettingsSchema, readValidated } from "./records.mjs";
import { probeCalled } from "./tool-exposure.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

/** @import { Fixture } from "../single-agent-parent.mjs" */

/** @param {Fixture} fixture */
export async function delegateReadOnly(fixture) {
  const { call, cwd, nativeStarts, runDetails, settled } = fixture;
  const target = path.join(cwd, "scope-target");
  fs.mkdirSync(path.join(target, "src"), { recursive: true });
  fs.writeFileSync(path.join(target, "src", "existing.ts"), "");
  const model = "single-agent-fixture/literal-model";

  for (const { name, readOnly } of [
    { name: "editable-run", readOnly: undefined },
    { name: "read-only-run", readOnly: true },
  ]) {
    const receipt = await call(
      "delegate",
      {
        prompt: name,
        cwd: "scope-target",
        model,
        ...(readOnly === true ? { readOnly: true } : {}),
      },
      name,
    );
    assert.equal(receipt.isError, false, contentText(receipt));
    const result = runDetails(await settled(receipt));
    assert.equal(result.output?.text, `CHILD_LITERAL_RESULT:${name}`);
    assert.equal(fs.realpathSync(result.cwd ?? ""), fs.realpathSync(target));
    assert.equal(result.readOnly, readOnly);
  }

  assert.equal(nativeStarts().length, 2, "both runs reached native actor start");
}

/** @param {Fixture} fixture */
export async function trust(fixture) {
  const { LaunchSchema, agentDir, call, requests, root, runDetails, runDir, sdk, settled } =
    fixture;
  const globalFile = path.join(agentDir, "settings.json");
  const globalSettings = readValidated(SettingsSchema, globalFile);
  fs.writeFileSync(globalFile, JSON.stringify({ ...globalSettings, defaultProjectTrust: "ask" }));
  /** @type {string | undefined} */
  let rememberedRunId;
  for (const decision of ["untrusted", "remembered", "global-policy"]) {
    const target = path.join(root, decision);
    const marker = path.join(root, `extension-${decision}`);
    fs.mkdirSync(path.join(target, ".pi/extensions"), { recursive: true });
    fs.writeFileSync(path.join(target, "AGENTS.md"), `TARGET_PROJECT_INSTRUCTION_${decision}`);
    fs.writeFileSync(
      path.join(target, ".pi/settings.json"),
      JSON.stringify({
        defaultProjectTrust: "always",
      }),
    );
    fs.writeFileSync(
      path.join(target, ".pi/extensions/sentinel.js"),
      `import fs from 'node:fs'; export default function(){fs.writeFileSync(${JSON.stringify(marker)},'loaded');}`,
    );
    if (decision === "remembered") {
      new sdk.ProjectTrustStore(agentDir).set(target, true);
    } else if (decision === "global-policy") {
      fs.writeFileSync(
        globalFile,
        JSON.stringify({ ...globalSettings, defaultProjectTrust: "always" }),
      );
    }
    // Every assertion follows the actual target loader and provider completing.
    const launched = await call(
      "delegate",
      {
        prompt: `TRUST_LITERAL_${decision}`,
        cwd: target,
        model: "single-agent-fixture/literal-model",
      },
      `trust-${decision}`,
    );
    const result = await settled(launched);
    assert.equal(result.isError, false, JSON.stringify(result));
    if (decision === "remembered") {
      rememberedRunId = runDetails(result).id;
    }
    assert.equal(
      readValidated(LaunchSchema, path.join(runDir(runDetails(result).id), "launch.json")).trusted,
      decision !== "untrusted",
    );
    assert.equal(fs.existsSync(marker), decision !== "untrusted");
    const observed = requests().find((request) => request.prompt === `TRUST_LITERAL_${decision}`);
    assert.ok(observed !== undefined, "expected the trust request");
    assert.match(
      JSON.stringify(observed.context),
      new RegExp(`TARGET_PROJECT_INSTRUCTION_${decision}`),
    );
  }
  // Continuing a trusted run into a different cwd must recompute trust for the override directory.
  assert.ok(rememberedRunId !== undefined, "expected remembered run ID");
  fs.writeFileSync(globalFile, JSON.stringify({ ...globalSettings, defaultProjectTrust: "ask" }));
  const untrustedOverride = path.join(root, "continue-untrusted-override");
  const untrustedMarker = path.join(root, "extension-continue-untrusted");
  fs.mkdirSync(path.join(untrustedOverride, ".pi/extensions"), { recursive: true });
  fs.writeFileSync(
    path.join(untrustedOverride, ".pi/settings.json"),
    JSON.stringify({ defaultProjectTrust: "always" }),
  );
  fs.writeFileSync(
    path.join(untrustedOverride, ".pi/extensions/sentinel.js"),
    `import fs from 'node:fs'; export default function(){fs.writeFileSync(${JSON.stringify(untrustedMarker)},'loaded');}`,
  );
  const continuedUntrusted = await settled(
    await call(
      "agent_runs",
      {
        action: "continue",
        id: rememberedRunId,
        prompt: "TRUST_CONTINUE_UNTRUSTED_OVERRIDE",
        cwd: untrustedOverride,
      },
      "trust-continue-untrusted",
    ),
  );
  assert.equal(continuedUntrusted.isError, false, JSON.stringify(continuedUntrusted));
  assert.equal(
    readValidated(LaunchSchema, path.join(runDir(runDetails(continuedUntrusted).id), "launch.json"))
      .trusted,
    false,
  );
  assert.equal(fs.existsSync(untrustedMarker), false);

  const trustedOverride = path.join(root, "continue-trusted-override");
  const trustedMarker = path.join(root, "extension-continue-trusted");
  fs.mkdirSync(path.join(trustedOverride, ".pi/extensions"), { recursive: true });
  fs.writeFileSync(
    path.join(trustedOverride, ".pi/extensions/sentinel.js"),
    `import fs from 'node:fs'; export default function(){fs.writeFileSync(${JSON.stringify(trustedMarker)},'loaded');}`,
  );
  new sdk.ProjectTrustStore(agentDir).set(trustedOverride, true);
  const continuedTrusted = await settled(
    await call(
      "agent_runs",
      {
        action: "continue",
        id: runDetails(continuedUntrusted).id,
        prompt: "TRUST_CONTINUE_TRUSTED_OVERRIDE",
        cwd: trustedOverride,
      },
      "trust-continue-trusted",
    ),
  );
  assert.equal(continuedTrusted.isError, false, JSON.stringify(continuedTrusted));
  assert.equal(
    readValidated(LaunchSchema, path.join(runDir(runDetails(continuedTrusted).id), "launch.json"))
      .trusted,
    true,
  );
  assert.equal(fs.existsSync(trustedMarker), true);

  const continuedUnchanged = await settled(
    await call(
      "agent_runs",
      {
        action: "continue",
        id: runDetails(continuedTrusted).id,
        prompt: "TRUST_CONTINUE_UNCHANGED_CWD",
      },
      "trust-continue-unchanged",
    ),
  );
  assert.equal(continuedUnchanged.isError, false, JSON.stringify(continuedUnchanged));
  assert.equal(
    readValidated(LaunchSchema, path.join(runDir(runDetails(continuedUnchanged).id), "launch.json"))
      .trusted,
    true,
  );
}

/**
 * @param {Fixture} fixture
 * @param {NonNullable<Fixture["exposure"]>} exposure
 */
export async function toolExposure(fixture, exposure) {
  const { call, runDetails, settled } = fixture;
  const launched = await call(
    "delegate",
    { prompt: "EXPOSURE_PROBE", model: "single-agent-fixture/literal-model" },
    "exposure-launch",
  );
  assert.equal(runDetails(await settled(launched)).status, "completed");
  probeCalled(fixture, exposure.declared);
}
