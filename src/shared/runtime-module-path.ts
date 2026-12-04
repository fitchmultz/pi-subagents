import { fileURLToPath } from "node:url";

export function resolveRuntimeModulePath(moduleUrl: string, relativeStem: string): string {
  const ext = fileURLToPath(moduleUrl).endsWith(".ts") ? ".ts" : ".js";
  return fileURLToPath(new URL(`${relativeStem}${ext}`, moduleUrl));
}
