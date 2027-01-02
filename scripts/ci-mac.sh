#!/usr/bin/env bash
set -euo pipefail
export LC_ALL=C

suite_pattern='^macos-fork\.([0-9a-f]{40})\.([0-9a-f]{40})$'
if [[ $# != 1 || ! ${1:-} =~ $suite_pattern ]]; then
  printf '%s\n' 'Usage: ci-mac.sh macos-fork.<lowercase fork SHA>.<lowercase editor SHA>' >&2
  exit 2
fi
export PI_FORK_REF="${BASH_REMATCH[1]}"
editor_ref="${BASH_REMATCH[2]}"

export GIT_TERMINAL_PROMPT=0

source_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
automation_ref=$(
  awk '$1 == "uses:" && $2 ~ /^fitchmultz\/\.github\/\.github\/workflows\/macos-run\.yml@/ {
    split($2, parts, "@")
    print parts[2]
  }' "$source_dir/.github/workflows/pi-compatibility.yml"
)
sha_pattern='^[0-9a-f]{40}$'
if [[ ! $automation_ref =~ $sha_pattern ]]; then
  printf '%s\n' 'Expected one pinned macos-run.yml call in pi-compatibility.yml' >&2
  exit 1
fi

root=$(mktemp -d "${TMPDIR:-/tmp}/ps-mac.XXXXXXXX")
result=0
trap '
  result=$?
  chmod -R u+rwX -- "$root" 2>/dev/null || true
  if ! rm -rf -- "$root" && [[ $result == 0 ]]; then result=1; fi
  exit "$result"
' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

export npm_config_userconfig="$root/pm-user.npmrc"
export npm_config_globalconfig="$root/pm-global.npmrc"
export npm_config_cache="${npm_config_cache:-$HOME/.npm}"
export NODE_COMPILE_CACHE="$root/node-compile-cache"
: > "$npm_config_userconfig"
: > "$npm_config_globalconfig"

checkout() {
  local repo=$1 ref=$2 dest=$3
  printf 'Checking out %s at %s\n' "$repo" "$ref"
  git init --quiet "$dest"
  git -C "$dest" remote add origin "https://github.com/fitchmultz/$repo.git"
  git -C "$dest" fetch --quiet --depth 1 --no-tags origin "$ref"
  git -C "$dest" checkout --quiet --detach FETCH_HEAD
  test "$(git -C "$dest" rev-parse HEAD)" = "$ref"
}

checkout .github "$automation_ref" "$root/automation"
mkdir -p "$root/tools/bin"
pm=$(node -p 'require(process.argv[1]).packageManager' "$root/automation/package.json")
pm_pattern='^npm@[0-9]+\.[0-9]+\.[0-9]+$'
if [[ ! $pm =~ $pm_pattern ]]; then
  printf 'Expected an exact npm pin in automation package.json, got %s\n' "$pm" >&2
  exit 1
fi
node_executable=$(node -p 'process.execPath')
node_bin=${node_executable%/*}
# Isolated host commands prepend the running Node's directory to PATH.
if [[ $(cd "$root" && PATH="$node_bin:$PATH" npm --version) != "${pm#npm@}" ]]; then
  (
    cd "$root"
    npm install --global --prefix "$root/tools" --ignore-scripts --no-audit --no-fund "$pm"
  )
  cp "$node_executable" "$root/tools/bin/node"
fi
export PATH="$root/tools/bin:$node_bin:$PATH"
test "$(cd "$root" && npm --version)" = "${pm#npm@}"
printf 'Using reviewed %s\n' "$pm"

install_tool() {
  local binary=$1 url=$2 digest=$3 archive="$root/$1.tar.gz"
  curl -fsSL --retry 3 "$url.tar.gz" -o "$archive"
  printf '%s  %s\n' "$digest" "$archive" | shasum -a 256 -c -
  tar -xzf "$archive" -C "$root/tools/bin" --strip-components=1 "${url##*/}/$binary"
}

if ! command -v fd >/dev/null 2>&1; then
  install_tool fd "https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-aarch64-apple-darwin" \
    81bf98a16d3d7230e4a9123fcede243d71ea31a577113476ed43f1cdf4773162
fi
if ! command -v rg >/dev/null 2>&1; then
  install_tool rg "https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-aarch64-apple-darwin" \
    5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1
fi

checkout pi-apply-edits "$editor_ref" "$root/editor"
(
  cd "$root/editor"
  npm ci --omit=dev --ignore-scripts --legacy-peer-deps --no-audit --no-fund
  changes=$(git status --porcelain --untracked-files=all)
  test -z "$changes"
)
export PI_EDITOR_RECEIPT_TEST_ROOT="$root/editor"
printf 'Prepared editor at %s\n' "$editor_ref"

checkout pi "$PI_FORK_REF" "$root/fork"
(
  cd "$root/fork"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run hydrate:model-data
  PI_OFFLINE=1 npm run build:offline
  node ../automation/scripts/pack-fork.mjs . "$root/fork-package" "$PI_FORK_REF"
  git diff --exit-code
)
printf 'Packed fork at %s\n' "$PI_FORK_REF"

# Workers cannot consume the parent run's artifacts. Pack the same source commit locally.
node --input-type=module - "$root" "$source_dir" <<'NODE'
import { pathToFileURL } from "node:url";
const [, , root, source] = process.argv;
const { stageSource } = await import(pathToFileURL(`${root}/automation/scripts/workspace.mjs`));
stageSource(source, `${root}/candidate`);
NODE
mkdir "$root/npm-candidate"
(
  cd "$root/candidate"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  npm pack --ignore-scripts --pack-destination "$root/npm-candidate"
)
set -- "$root"/npm-candidate/*.tgz
test "$#" = 1
test -f "$1"
export PI_COMPAT_TARBALL="$1"

# Keep collecting partition results after a failure, as the Linux matrix does.
for partition in smoke 1/3 2/3 3/3; do
  printf 'Qualifying macOS fork partition %s\n' "$partition"
  args=(--phase smoke)
  if [[ $partition != smoke ]]; then
    args=(--phase tests --shard "$partition")
  fi
  node "$source_dir/.github/scripts/ci-host.mjs" fork "$root/fork-package" "$root/automation" \
    "$root/candidate" "${args[@]}" || result=$?
done
exit "$result"
