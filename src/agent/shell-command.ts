import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveRuntimeModulePath } from "../shared/runtime-module-path.ts";
import { processSchema } from "./contracts.ts";
import { ownIdentity } from "./process.ts";
import { read, safeId } from "./storage.ts";

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// The actor can attest to its own birth without looking it up again. Check the
// shell's kernel parent on both sides of publication: a recycled actor PID
// cannot become the parent of this running shell. The helper's own PPID proves
// that the supplied $$ really belongs to the calling shell.
const DARWIN_REGISTER = String.raw`set -efuC
umask 077
export LC_ALL=C
dir=$1 token=$2 actor=$3 expected=$4 pid=$7
ledger=$dir/shells/$token file=$5.json data=$5.json.$6.data
refuse() {
  printf 'Native shell registration: %s\n' "$1" >&2
  exit 1
}
[ "$PPID" = "$pid" ] || refuse "requires its actual parent shell."
owner() {
  {
    IFS= read -r current || refuse "cannot read the owner record."
    if IFS= read -r tail || [ -n "$tail" ]; then refuse "invalid owner record."; fi
  } < "$dir/actor.lock/process.json"
  [ "$current" = "$expected" ] || refuse "owner was replaced."
  [ ! -e "$dir/stopping-$token.json" ] || refuse "owner is stopping."
}
birth=$(/bin/ps -p "$pid" -o ppid= -o pgid= -o lstart=) || refuse "cannot read shell birth."
set -- $birth
[ "$#" = 7 ] && [ "$2" = "$pid" ] || refuse "cannot verify process-group birth."
[ "$1" = "$actor" ] || refuse "owner is no longer the shell's parent."
owner
# A shell cannot survive a reboot. Close its complete private witness
# before atomic publication, keeping both kernel parent checks around it.
exec 3> "$ledger/$data"
trap '/bin/rm -f "$ledger/$data"' EXIT
printf '{"pid":%s,"identity":"%s %s %s %s %s %s","token":"%s"}\n' \
  "$pid" "$3" "$4" "$5" "$6" "$7" "$pid" "$token" >&3
exec 3>&-
if /bin/ln "$ledger/$data" "$ledger/$file" 2>/dev/null; then
  /bin/rm "$ledger/$data"
else
  /bin/ln -s "$data" "$ledger/$file"
fi
trap - EXIT
parent=$(/bin/ps -p "$pid" -o ppid=) || refuse "cannot read the shell's parent."
set -- $parent
[ "$#" = 1 ] && [ "$1" = "$actor" ] || refuse "owner is no longer the shell's parent."
owner`;

function darwinRegistrar(directory: string, token: string): string {
  const owner = read(path.join(directory, "actor.lock/process.json"), processSchema);
  if (
    owner?.pid !== process.pid ||
    owner.token !== token ||
    owner.identity === "unverified" ||
    owner.identity !== ownIdentity().identity
  ) {
    throw new Error("Native shell owner is absent or replaced.");
  }
  const ledger = path.join(directory, "shells", safeId(token));
  fs.mkdirSync(ledger, { recursive: true, mode: 0o700 });
  // lstart is zone-local. A command prefix can change TZ; record in the
  // actor's zone without changing the environment of the user's shell.
  const zone = process.env.TZ === undefined ? "unset TZ" : `export TZ=${quote(process.env.TZ)}`;
  return [
    "/bin/sh",
    "-c",
    `${zone}\n${DARWIN_REGISTER}`,
    "register",
    directory,
    token,
    String(process.pid),
    JSON.stringify(owner),
    randomUUID(),
    randomUUID(),
  ]
    .map(quote)
    .join(" ");
}

export function shellCommand(command: string, directory: string, token: string): string {
  const register =
    process.platform === "darwin"
      ? darwinRegistrar(directory, token)
      : [process.execPath, resolveRuntimeModulePath(import.meta.url, "./shell"), directory, token]
          .map(quote)
          .join(" ");
  return `if ! ${register} "$$"; then exit 125; fi\n${command}`;
}
