#!/usr/bin/env bash
# The brand files published to wyrd.foo with the user docs, and their sources.
# `write` makes each copy, and build.sh runs it. `check` fails when a copy
# differs from its source, and `task lint` runs it.
set -euo pipefail
cd "$(dirname "$0")/.."

# Source and copy, relative to the repository root.
copies=(
  "brand/broam-logo.svg docs/user/assets/logo.svg"
  "brand/broam-logo-dark.svg docs/user/assets/logo-dark.svg"
  "brand/broam-icon.svg docs/user/assets/favicon.svg"
)

check() {
  local pair source copy failed=0
  for pair in "${copies[@]}"; do
    read -r source copy <<<"$pair"
    if ! cmp -- "$source" "$copy"; then
      echo "$copy must match $source. Run brand/published-copies.sh write." >&2
      failed=1
    fi
  done
  return "$failed"
}

write() {
  local pair source copy
  for pair in "${copies[@]}"; do
    read -r source copy <<<"$pair"
    cp -- "$source" "$copy"
  done
}

case "${1:-}" in
  check) check ;;
  write) write ;;
  *)
    echo "usage: $0 check|write" >&2
    exit 2
    ;;
esac
