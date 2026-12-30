#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  printf '%s\n' 'Usage: bash scripts/linux-smoke-guest.sh [--as-node]

Container entrypoint invoked by scripts/linux-smoke.sh. Reads a source tarball on
stdin, unpacks it alongside /native-pi.tar.gz, and runs npm run ci as user node.

Exit codes: 0 passed; 1 validation failed; 2 invalid arguments.'
  exit 0
fi

if [[ "${1:-}" == "--as-node" ]]; then
  if [[ $# -ne 1 ]]; then
    printf '%s\n' 'Unexpected arguments; use --help.' >&2
    exit 2
  fi
  node --version
  npm --version
  uname -sm
  # The archive omits .git, so initialize and stage files for Git-based inventory checks.
  git init --quiet
  git add -A
  npm ci --ignore-scripts
  node .github/scripts/install-linux-linters.mjs
  export PI_PACKAGE_DIR="$PWD/../native-pi/packages/coding-agent"
  ln -sf "$PI_PACKAGE_DIR/dist/bundle/cli.js" node_modules/.bin/pi
  export PATH="$PWD/node_modules/.bin:$PATH"
  pi --version
  exec npm run ci
fi

if [[ $# -ne 0 ]]; then
  printf '%s\n' 'Unexpected arguments; use --help.' >&2
  exit 2
fi

root=
child=
cleanup() {
  local status=$?
  trap '' INT TERM
  if [[ -n $child ]]; then
    kill -TERM "$child" 2>/dev/null || :
    wait "$child" || :
  fi
  if [[ -n $root ]]; then
    rm -rf -- "$root"
  fi
  trap - EXIT INT TERM
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

self_path="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
root=$(mktemp -d)
mkdir "$root/workspace" "$root/native-pi"
tar -xf - -C "$root/workspace"
tar -xzf /native-pi.tar.gz -C "$root/native-pi" --strip-components=1
chown -R node:node "$root"
cd "$root/workspace"

# Defer cancellation until cleanup has the child's PID.
interrupted=0
trap 'interrupted=130' INT
trap 'interrupted=143' TERM
runuser -u node -- bash "$self_path" --as-node &
child=$!
trap 'exit 130' INT
trap 'exit 143' TERM
if (( interrupted )); then
  exit "$interrupted"
fi
status=0
wait "$child" || status=$?
child=
if (( status != 0 )); then
  exit "$status"
fi
