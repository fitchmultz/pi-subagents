#!/usr/bin/env bash
set -euo pipefail

if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
  printf '%s\n' 'Usage: bash scripts/linux-smoke.sh

Validate committed HEAD in Docker against a credential-free, prebuilt supported Pi
Linux archive with a single top-level pi/ directory and built SDK/CLI output.

Example:
  PI_LINUX_PI_ARCHIVE=/tmp/pi-linux.tar.gz bash scripts/linux-smoke.sh

Environment:
  PI_LINUX_PI_ARCHIVE  Absolute archive path (required)
  PI_LINUX_IMAGE       Custom Node 24.22.3+ Linux image (default: pinned node:24.22.3-bookworm)

Exit codes: 0 passed; 1 validation failed; 2 invalid arguments.'
  exit 0
fi
if [[ $# -ne 0 ]]; then
  printf '%s\n' 'No arguments accepted; use --help.' >&2
  exit 2
fi
: "${PI_LINUX_PI_ARCHIVE:?Set PI_LINUX_PI_ARCHIVE to an absolute path to a credential-free prebuilt supported Linux Pi .tar.gz (top-level pi/) with its Linux dependencies and built SDK/CLI.}"

image=${PI_LINUX_IMAGE:-node:24.22.3-bookworm@sha256:49f7adaf9f1574bc45c20ea317139b39a59d7e758d0e93745e112fd85cb42623}
child=
container_name=
scratch=$(mktemp -d)
cleanup() {
  local status=$?
  trap '' INT TERM
  if [[ -n $child ]]; then
    kill -TERM "$child" 2>/dev/null || :
  fi
  # An attached Docker CLI can wait indefinitely for a container that ignores TERM.
  if [[ -n $container_name && $status != 0 ]]; then
    docker rm -f "$container_name" >/dev/null 2>&1 || :
  fi
  if [[ -n $child ]]; then
    wait "$child" || :
  fi
  rm -rf -- "$scratch"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Defer cancellation across fork and PID assignment so cleanup always owns the child.
run() {
  local interrupted=0 status=0
  trap 'interrupted=130' INT
  trap 'interrupted=143' TERM
  "$@" <&0 &
  child=$!
  trap 'exit 130' INT
  trap 'exit 143' TERM
  if (( interrupted )); then
    exit "$interrupted"
  fi
  wait "$child" || status=$?
  child=
  return "$status"
}

run git -C "$(dirname "$0")/.." archive HEAD > "$scratch/source.tar"
container_name="pi-subagents-${scratch##*/}"
run docker run --name "$container_name" --rm --init -i \
  --mount "type=bind,src=$PI_LINUX_PI_ARCHIVE,dst=/native-pi.tar.gz,readonly" \
  "$image" bash -c '
set -euo pipefail
root=$(mktemp -d)
mkdir "$root/workspace" "$root/native-pi"
tar -xf - -C "$root/workspace"
tar -xzf /native-pi.tar.gz -C "$root/native-pi" --strip-components=1
chown -R node:node "$root"
cd "$root/workspace"
exec runuser -u node -- bash -c '\''
set -euo pipefail
node --version
npm --version
uname -sm
# The archive omits .git, but source inventory checks use Git ignore rules.
git init --quiet
npm ci
node .github/scripts/install-linux-linters.mjs
export PI_PACKAGE_DIR="$PWD/../native-pi/packages/coding-agent"
ln -sf "$PI_PACKAGE_DIR/dist/bundle/cli.js" node_modules/.bin/pi
export PATH="$PWD/node_modules/.bin:$PATH"
pi --version
exec npm run ci
'\''
' < "$scratch/source.tar"
