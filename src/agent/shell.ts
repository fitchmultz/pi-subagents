import { randomUUID } from "node:crypto";
import * as path from "node:path";
import * as fs from "node:fs";
import { readChildProcessIdentity, readProcessClock } from "../shared/post-exit-stdio-guard.ts";
import { read, write } from "./storage.ts";
import { processSchema } from "./contracts.ts";
import { published, verifyProcess } from "./process.ts";

// Called by the actual native shell before executing any user command.
const directory = process.argv.at(2),
  token = process.argv.at(3),
  rawPid = process.argv.at(4);
const pid = Number(rawPid);
if (
  directory === undefined ||
  token === undefined ||
  !Number.isSafeInteger(pid) ||
  pid < 1 ||
  process.ppid !== pid
) {
  throw new Error("Native shell registration requires its actual parent shell.");
}
const identity = readChildProcessIdentity(pid, "leader");
if (identity === undefined) {
  throw new Error("Cannot verify the native shell's process-group birth.");
}
function verifyOwner(dir: string, claim: string): void {
  const file = path.join(dir, "actor.lock/process.json");
  const owner = published(file, read(file, processSchema));
  if (
    !owner ||
    owner.token !== claim ||
    !verifyProcess(owner) ||
    fs.existsSync(path.join(dir, `stopping-${claim}.json`))
  ) {
    throw new Error("Native shell owner is absent, replaced or stopping.");
  }
}
verifyOwner(directory, token);
write(
  path.join(directory, "shells", token, `${randomUUID()}.json`),
  {
    pid,
    identity,
    token,
    clock: readProcessClock(),
  },
  true,
);
verifyOwner(directory, token);
