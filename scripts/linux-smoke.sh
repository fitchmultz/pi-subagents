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
  PI_LINUX_IMAGE       Custom Node 26.13.1+ Linux image (default: pinned node:26.13.1-bookworm)

Exit codes: 0 passed; 1 validation failed; 2 invalid arguments.'
  exit 0
fi
if [[ $# -ne 0 ]]; then
  printf '%s\n' 'No arguments accepted; use --help.' >&2
  exit 2
fi
: "${PI_LINUX_PI_ARCHIVE:?Set PI_LINUX_PI_ARCHIVE to an absolute path to a credential-free prebuilt supported Linux Pi .tar.gz (top-level pi/) with its Linux dependencies and built SDK/CLI.}"

image=${PI_LINUX_IMAGE:-node:26.13.1-bookworm@sha256:893ea48106e988a5f91e69629d6472600daa9d0494adf7db87eb0b886ce82255}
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
archive="$PWD/../native-pi"
agent_root="$archive/packages/coding-agent"
test -f "$agent_root/package.json"
test -f "$agent_root/dist/index.js"
for package_dir in "$archive"/packages/*; do
  test -f "$package_dir/package.json" || continue
  package_name=$(node -p "JSON.parse(require(\"node:fs\").readFileSync(process.argv[1], \"utf8\")).name" "$package_dir/package.json")
  case "$package_name" in
    @earendil-works/pi-*)
      rm -rf "node_modules/$package_name"
      mkdir -p "node_modules/$(dirname "$package_name")"
      ln -s "$(realpath "$package_dir")" "node_modules/$package_name"
      ;;
  esac
done
agent_root=$(realpath "$agent_root")
host_cli="$agent_root/$(node -p "JSON.parse(require(\"node:fs\").readFileSync(process.argv[1], \"utf8\")).bin.pi" "$agent_root/package.json")"
unset PI_PACKAGE_DIR
export PI_COMPAT_HOST=fork
export PI_COMPAT_EXPECTED_PACKAGE_DIR="$agent_root"
export PI_COMPAT_EXPECTED_VERSION="$(node -p "JSON.parse(require(\"node:fs\").readFileSync(process.argv[1], \"utf8\")).version" "$agent_root/package.json")"
export PI_HOST_INDEX="$agent_root/dist/index.js"
export PI_HOST_CLI="$host_cli"
ln -sf "$host_cli" node_modules/.bin/pi
export PATH="$PWD/node_modules/.bin:$PATH"
node scripts/compat-host.mjs
pi --version
exec npm run ci
'\''
' < "$scratch/source.tar"
