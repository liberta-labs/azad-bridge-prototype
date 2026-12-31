#!/usr/bin/env bash
# Builds one of the project's images from the files as git holds them, not from the checkout's
# folder. So an image gets line ends as committed, whatever the checkout writes, and nothing git
# does not track: no .env, no state of a run, no build output.
#
# Usage: docker/run/build.sh [--image run|prover] [--worktree] [--tag <name>] [-- <more arguments for docker build>]
#   --image      which image: "run", the default (docker/run/Dockerfile), or "prover"
#                (docker/prover/Dockerfile).
#   --worktree   build from the checkout's tracked files as they are now, with the new files of
#                its source folders, in place of the last commit. Nothing is committed or staged.
#   --tag        the image's name. The default is azad-btc/<image>:dev.
# Run it from Git Bash or WSL on Windows. It needs git and a Docker engine.
set -euo pipefail

root="$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)"
cd "$root"

image="run"
tag=""
tree="HEAD"
worktree=0
usage() {
  echo "usage: $0 [--image run|prover] [--worktree] [--tag <name>] [-- <docker build arguments>]" >&2
  exit 2
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --image) image="${2:-}"; shift ;;
    --worktree) worktree=1 ;;
    --tag) tag="${2:-}"; shift ;;
    --) shift; break ;;
    *) usage ;;
  esac
  shift
done
case "$image" in
  run | prover) ;;
  *) usage ;;
esac
if [ -z "$tag" ]; then tag="azad-btc/$image:dev"; fi

if [ "$worktree" -eq 1 ]; then
  # A tree of the tracked files as they are, with what is new in the folders that hold sources,
  # made in an index of its own, so the checkout's index and its branch stay as they are. A new
  # file that git ignores stays out, and so does every new file outside those folders.
  index="$(git rev-parse --absolute-git-dir)/azad-image-index"
  trap 'rm -f "$index"' EXIT
  cp "$(git rev-parse --absolute-git-dir)/index" "$index"
  GIT_INDEX_FILE="$index" git add -u
  GIT_INDEX_FILE="$index" git add -- src test contracts rust aztec docker docs settings
  tree="$(GIT_INDEX_FILE="$index" git write-tree)"
fi

revision="$(git rev-parse --short "$tree")"
if [ "$worktree" -eq 1 ]; then revision="tree $revision, on commit $(git rev-parse --short HEAD)"; fi
echo "Building $tag from $revision"
git -c core.autocrlf=false archive --format=tar "$tree" \
  | docker build --file "docker/$image/Dockerfile" --tag "$tag" --build-arg "AZAD_REVISION=$revision" "$@" -
