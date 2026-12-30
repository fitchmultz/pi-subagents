import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";

/** @param {string} url */
async function download(url) {
  for (let attempt = 1; ; attempt++) {
    const signal = AbortSignal.timeout(30_000);
    const response = await fetch(url, { signal }).catch((/** @type {unknown} */ error) => {
      if (attempt === 3) {
        throw error;
      }
      return null;
    });
    if (response === null) {
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {
        // The HTTP status still determines whether this attempt is retryable.
      });
      if (attempt < 3 && (response.status === 429 || response.status >= 500)) {
        continue;
      }
      throw new Error(`${url}: HTTP ${response.status}`);
    }
    try {
      return await response.bytes();
    } catch (error) {
      if (attempt === 3) {
        throw error;
      }
    }
  }
}

// Both the static job and the Docker smoke use npm's project-local PATH.
assert.equal(process.platform, "linux");
assert.ok(process.arch === "x64" || process.arch === "arm64");
const arm = process.arch === "arm64";
for (const { url, digest, member, strip } of [
  {
    url: `https://github.com/koalaman/shellcheck/releases/download/v0.12.0/shellcheck-v0.12.0.linux.${arm ? "aarch64" : "x86_64"}.tar.gz`,
    digest: arm
      ? "67c620344c90f87fe229844d537bc45499c9e6bb93efeb136d0ccf05b6f51aed"
      : "11b3672390576d2dc9d7172d52d51a90f917100b07e0f840a1a96bcc6bc9294e",
    member: "shellcheck-v0.12.0/shellcheck",
    strip: 1,
  },
  {
    url: `https://github.com/rhysd/actionlint/releases/download/v1.7.12/actionlint_1.7.12_linux_${arm ? "arm64" : "amd64"}.tar.gz`,
    digest: arm
      ? "325e971b6ba9bfa504672e29be93c24981eeb1c07576d730e9f7c8805afff0c6"
      : "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8",
    member: "actionlint",
    strip: 0,
  },
]) {
  const input = await download(url);
  if (hash("sha256", input) !== digest) {
    throw new Error(`Checksum mismatch: ${url}`);
  }
  execFileSync(
    "tar",
    ["-xzf", "-", "-C", "node_modules/.bin", `--strip-components=${strip}`, member],
    { input },
  );
}
