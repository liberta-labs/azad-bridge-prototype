#!/usr/bin/env bash
# Runs Argo's own test suite on the pinned and patched source, with the pinned toolchain and the
# locked dependencies. Run rust/scripts/fetch-argo.sh first.
#
# CARGO_TARGET_DIR overrides where the build goes. On WSL a folder on the Linux side builds much
# faster than one under /mnt/c.
set -euo pipefail

rust_dir="$(cd "$(dirname "$0")/.." && pwd)"
toolchain="$(sed -n 's/^channel *= *"\(.*\)"/\1/p' "$rust_dir/rust-toolchain.toml")"
cd "${ARGO_DIR:-$rust_dir/vendor/argo}"
cargo "+$toolchain" test --release --locked "$@"
