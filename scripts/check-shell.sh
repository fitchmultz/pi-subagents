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
# Match its single diagnostic at the actual top-level key, never a job-level queue.
version=.github/workflows/npm-version.yml
queue_position=$(node scripts/version-queue.mjs "$version")
format='{{range .}}{{.Line}}:{{.Column}}:{{.Kind}}:{{println .Message}}{{end}}'
expected='unexpected key "queue" for "concurrency" section. expected one of "cancel-in-progress", "group"'
if ! diagnostics=$("$actionlint_bin" -shellcheck "$shellcheck_bin" -format "$format" "$version"); then
  if [[ "$diagnostics" != "$queue_position:syntax-check:$expected" ]]; then
    printf '%s: %s\n' "$version" "$diagnostics" >&2
    exit 1
  fi
fi
shopt -s nullglob
for workflow in .github/workflows/*.yml .github/workflows/*.yaml; do
  if [[ $workflow != "$version" ]]; then
    "$actionlint_bin" -shellcheck "$shellcheck_bin" "$workflow"
  fi
done
