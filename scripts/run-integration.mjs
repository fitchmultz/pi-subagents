import { availableParallelism } from "node:os";
import { run } from "node:test";
import { spec } from "node:test/reporters";

// The --test CLI sorts even explicit file arguments alphabetically. The programmatic
// runner preserves the longest-first schedule inside the same subprocess watchdog.
const tests = run({
  files: process.argv.slice(2),
  concurrency: Math.min(4, availableParallelism()),
});
tests.on("test:summary", ({ success }) => {
  if (!success) {
    process.exitCode = 1;
  }
});
tests.pipe(new spec()).pipe(process.stdout);
