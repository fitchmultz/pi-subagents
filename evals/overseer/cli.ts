import { parseArgs } from "node:util";
import { resolveFork } from "../../scripts/fork-host.mjs";

const string = { type: "string" } as const;
const boolean = { type: "boolean" } as const;
const multiple = { type: "string", multiple: true } as const;
const options = {
  fork: boolean,
  "fork-dir": string,
  cases: string,
  out: string,
  spec: string,
  journal: string,
  leaf: string,
  line: string,
  bytes: string,
  sha256: string,
  "owner-journal": string,
  "owner-line": string,
  "owner-leaf": string,
  "owner-bytes": string,
  "owner-sha256": string,
  "watcher-job": multiple,
  "watcher-log": multiple,
  repo: string,
  from: string,
  to: string,
  "focus-from": string,
  escalation: string,
  strategies: string,
  judge: string,
  repeats: string,
  concurrency: string,
  module: string,
  live: boolean,
  recordings: string,
  captures: string,
  "include-sensitivity": boolean,
  "allow-repo-dir": boolean,
};
const parse = (args: string[]) => parseArgs({ args, options, allowPositionals: true });
export type Flags = ReturnType<typeof parse>["values"];

export async function main(args: string[]): Promise<void> {
  const { positionals, values: flags } = parse(args);
  const [command] = positionals;
  if (command === undefined || positionals.length !== 1) {
    throw new Error("Expected extract, validate, run or compare");
  }
  // Register the selected cohort before importing any SDK or evaluator module.
  // The test runner may already have preloaded this hook.
  const useFork =
    flags.fork === true ||
    flags["fork-dir"] !== undefined ||
    (process.env.PI_COMPAT_HOST === "fork" && process.env.PI_FORK_DIR !== undefined);
  const fork = useFork ? resolveFork(flags["fork-dir"]) : undefined;
  if (fork) {
    process.env.PI_FORK_DIR = fork.root;
    process.env.PI_PACKAGE_DIR = fork.root;
    await import("../../scripts/fork-host-hook.mjs");
  } else {
    // A CLI started inside Fitch Pi inherits its package override.
    delete process.env.PI_PACKAGE_DIR;
  }
  const { dispatch } = await import("./commands.ts");
  await dispatch(command, flags, fork);
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(
      error instanceof Error && !(error instanceof SyntaxError)
        ? error.message
        : "Invalid replay input",
    );
    process.exitCode = 1;
  } finally {
    // Fitch Pi provider pools can hold keepalive sockets after ModelRuntime.dispose().
    process.exit(process.exitCode ?? 0);
  }
}
