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
  PI_LINUX_IMAGE       Custom Node 26.13.1+ Linux image (default: pinned node:26.15.1-bookworm)

Exit codes: 0 passed; 1 validation failed; 2 invalid arguments.'
  exit 0
fi
if [[ $# -ne 0 ]]; then
  printf '%s\n' 'No arguments accepted; use --help.' >&2
  exit 2
fi
: "${PI_LINUX_PI_ARCHIVE:?Set PI_LINUX_PI_ARCHIVE to an absolute path to a credential-free prebuilt supported Linux Pi .tar.gz (top-level pi/) with its Linux dependencies and built SDK/CLI.}"

image=${PI_LINUX_IMAGE:-node:26.15.1-bookworm@sha256:46b1474ea201f33d5e7e48161021d9951de265d886ec0e638ebfb430ac3e84be}
child=
container_name=
scratch=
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
  if [[ -n $scratch ]]; then
    rm -rf -- "$scratch"
  fi
  trap - EXIT INT TERM
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
scratch=$(mktemp -d)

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

script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
run git -C "$script_dir/.." archive HEAD > "$scratch/source.tar"
container_name="pi-subagents-${scratch##*/}"
run docker run --name "$container_name" --rm --init -i \
  --mount "type=bind,src=$PI_LINUX_PI_ARCHIVE,dst=/native-pi.tar.gz,readonly" \
  --mount "type=bind,src=$script_dir/linux-smoke-guest.sh,dst=/linux-smoke-guest.sh,readonly" \
  "$image" bash /linux-smoke-guest.sh < "$scratch/source.tar"
