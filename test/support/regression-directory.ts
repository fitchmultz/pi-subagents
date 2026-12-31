import { mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { deferCleanup } from "./cleanup.ts";

export function testDirectory(t: TestContext, prefix: string): string {
  const dir = mkdtempDisposableSync(join(tmpdir(), prefix));
  deferCleanup(t, () => dir.remove());
  return dir.path;
}
