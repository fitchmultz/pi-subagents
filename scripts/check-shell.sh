#!/usr/bin/env bash
set -euo pipefail

if ! command -v shellcheck >/dev/null 2>&1; then
  printf '%s\n' 'check-shell requires shellcheck on PATH (on macOS: brew install shellcheck).' >&2
  exit 1
fi
if ! command -v actionlint >/dev/null 2>&1; then
  printf '%s\n' 'check-shell requires actionlint on PATH (on macOS: brew install actionlint).' >&2
  exit 1
fi
shellcheck_bin="$(command -v shellcheck)"
actionlint_bin="$(command -v actionlint)"
"$shellcheck_bin" --version >/dev/null
"$shellcheck_bin" scripts/*.sh

# https://github.com/rhysd/actionlint/issues/657: 1.7.12 cannot validate concurrency.queue.
version=.github/workflows/npm-version.yml
if ! awk '
  /^concurrency:[[:space:]]*(#.*)?$/ { in_concurrency = 1; next }
  /^[^[:space:]#]/ { in_concurrency = 0 }
  in_concurrency && /^[[:space:]]+queue:[[:space:]]*max([[:space:]]+#.*|[[:space:]]*)$/ { found++ }
  END { exit (found == 1 ? 0 : 1) }
' "$version"; then
  printf '%s\n' "$version must retain concurrency.queue: max" >&2
  exit 1
fi
"$actionlint_bin" -shellcheck "$shellcheck_bin" \
  -ignore 'unexpected key "queue" for "concurrency" section' "$version"
for workflow in .github/workflows/*.yml; do
  if [[ $workflow != "$version" ]]; then
    "$actionlint_bin" -shellcheck "$shellcheck_bin" "$workflow"
  fi
done
