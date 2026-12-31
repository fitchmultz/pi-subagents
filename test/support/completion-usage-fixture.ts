import fs from "node:fs";
import * as path from "node:path";
import type { Launch } from "../../src/agent/contracts.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "./agent-launch.ts";

export function makeCompletedRun(
  base: string,
  owner: string,
  id: string,
  options: {
    readonly output?: string;
    readonly error?: string;
    readonly status?: "completed" | "failed";
    readonly name?: string;
    readonly endedAt?: number;
    readonly createdAt?: number;
  } = {},
): { dir: string; launch: Launch; outputFile: string } {
  const dir = runDirectory(base, id);
  const launch = {
    ...usageLaunch(path.join(dir, "child.jsonl")),
    id,
    rootId: id,
    owner,
    createdAt: options.createdAt ?? 100,
    ...(options.name === undefined ? {} : { name: options.name }),
  };
  write(path.join(dir, "launch.json"), launch);
  write(path.join(dir, "result.json"), {
    id,
    owner,
    status: options.status ?? (options.error === undefined ? "completed" : "failed"),
    endedAt: options.endedAt ?? 200,
    ...(options.error === undefined ? {} : { error: options.error }),
  });
  const outputFile = path.join(dir, "output.txt");
  if (options.output !== undefined) {
    fs.writeFileSync(outputFile, options.output);
  }
  return { dir, launch, outputFile };
}
