import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeSdkRoot } from "./native-sdk.ts";

// Each test process owns its home/storage. The suite runner removes their common
// parent after exit; direct runs must not read or write the real ~/.pi.
const suiteRoot =
  process.env["PI_SUBAGENTS_TEST_SUITE_HOME"] !== undefined &&
  process.env["HOME"] === process.env["PI_SUBAGENTS_TEST_SUITE_HOME"]
    ? process.env["PI_SUBAGENTS_TEST_SUITE_HOME"]
    : undefined;
if (suiteRoot === undefined) {
  // A direct run must use its imported SDK, not the enclosing Pi launcher's SDK.
  if (process.env["PI_PACKAGE_DIR"] !== undefined) {
    process.env["PI_PACKAGE_DIR"] = nativeSdkRoot();
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PI_SUBAGENT_")) {
      delete process.env[key];
    }
  }
}
// macOS's per-user TMPDIR leaves too little space for observation socket names.
const home = mkdtempDisposableSync(
  join(suiteRoot ?? (process.platform === "darwin" ? "/tmp" : tmpdir()), "pi-subagents-"),
);
if (suiteRoot === undefined) {
  process.once("exit", () => home.remove());
}
const root = home.path;
process.env["PI_SUBAGENTS_TEST_SUITE_HOME"] = root;
process.env["HOME"] = root;
process.env["PI_INTERCOM_RUNTIME_DIR"] =
  suiteRoot === undefined ? join(root, "ic") : join(suiteRoot, `i${root.slice(-6)}`);
delete process.env["PI_CODING_AGENT_DIR"];
delete process.env["PI_PROVIDER"];
delete process.env["PI_MODEL"];
delete process.env["PI_REASONING_LEVEL"];
delete process.env["PI_SESSION_ID"];
delete process.env["PI_SESSION_FILE"];
delete process.env["PI_RESTART_SOCKET"];
delete process.env["PI_INTERCOM_ROOT_SESSION_ID"];
delete process.env["PI_INTERCOM_PARENT_SESSION_ID"];
for (const key of Object.keys(process.env)) {
  if (key.endsWith("_API_KEY") || key === "ANTHROPIC_AUTH_TOKEN" || key === "HF_TOKEN") {
    delete process.env[key];
  }
}
