#!/usr/bin/env bash
# Fetches Argo at the commit stage 2 is pinned to and applies the project's one change to it
# (SPEC.md section 8, settled). The result is the source every build of the circuit code uses.
#
# Usage: rust/scripts/fetch-argo.sh
# ARGO_DIR overrides where the source goes. The default is rust/vendor/argo, which git ignores.
set -euo pipefail

ARGO_REPO="https://github.com/idealgroup/argo"
# The head of the one open pull request against Argo, which is not on its main branch.
ARGO_PULL="1"
ARGO_COMMIT="ea0a384ff56051b42971d35cd7ea3a8148865133"

rust_dir="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$rust_dir/.." && pwd)"
# The evaluator counts matches that agree as one, so an operator cannot use up its one repair.
patch="$repo_root/rust/argo/decoder-fix.patch"
dest="${ARGO_DIR:-$rust_dir/vendor/argo}"

if [ ! -d "$dest/.git" ]; then
  mkdir -p "$(dirname "$dest")"
  git clone --quiet "$ARGO_REPO" "$dest"
fi
cd "$dest"
git fetch --quiet origin "pull/$ARGO_PULL/head"
# Start from the pinned commit exactly: nothing left over from an earlier fetch.
git checkout --quiet --force "$ARGO_COMMIT"
git clean -fdq
if [ "$(git rev-parse HEAD)" != "$ARGO_COMMIT" ]; then
  echo "Argo is not at the pinned commit $ARGO_COMMIT" >&2
  exit 1
fi
git apply --whitespace=nowarn "$patch"
echo "Argo at $ARGO_COMMIT with $(basename "$patch") applied, in $dest"
