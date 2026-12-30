import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");

export function isolatedRuntime(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join("/tmp", prefix));
  chmodSync(dir, 0o700);
  const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
  process.env["PI_INTERCOM_RUNTIME_DIR"] = dir;
  t.after(() => {
    if (previous === undefined) {
      delete process.env["PI_INTERCOM_RUNTIME_DIR"];
    } else {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeWritableTree(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        makeWritableTree(join(dir, entry.name));
      }
    }
  } catch {
    // Directory may already be removed.
  }
}

export function makePrivateDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  t.after(() => {
    makeWritableTree(dir);
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function sampleFrom(): SessionInfo {
  return { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
}
