import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";

export function createFakePackage(
  t: TestContext,
  manifestContent: string | undefined,
  options?: { readonly includeBundle?: boolean },
): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "ps-sdk-loader-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const pkgRoot = path.join(parent, "pkg");
  fs.mkdirSync(path.join(pkgRoot, "dist", "bundle"), { recursive: true });
  if (manifestContent !== undefined) {
    fs.writeFileSync(path.join(pkgRoot, "package.json"), manifestContent);
  }
  fs.writeFileSync(
    path.join(pkgRoot, "dist", "index.js"),
    'export const source = "unbundled-index";\n',
  );
  if (options?.includeBundle === true) {
    fs.writeFileSync(
      path.join(pkgRoot, "dist", "bundle", "index.js"),
      'export const source = "bundled-sdk";\n',
    );
  }
  return pkgRoot;
}
