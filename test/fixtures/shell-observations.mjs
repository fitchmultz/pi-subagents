import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, join } from "node:path";
import { mock } from "node:test";

const spawns = mock.method(childProcess, "execFileSync");
const reads = mock.method(fs, "readFileSync");
syncBuiltinESMExports();
process.on("exit", () => {
  const dir = process.argv[2];
  if (dir !== undefined) {
    fs.writeFileSync(
      join(dir, "observations.json"),
      JSON.stringify({
        ps: spawns.mock.calls.flatMap(({ arguments: [file, args] }) =>
          basename(file) === "ps" ? [args] : [],
        ),
        statReads: reads.mock.calls.filter(
          ({ arguments: [file] }) =>
            typeof file === "string" && /^\/proc\/self\/fd\/\d+\/stat$/.test(file),
        ).length,
      }),
    );
  }
});
