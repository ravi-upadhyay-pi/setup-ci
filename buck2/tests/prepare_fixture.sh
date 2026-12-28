#!/usr/bin/env bash
# Stages a standalone Buck2 smoke-test fixture repo in DEST_DIR with a unique per-run salt.
# Usage: prepare_fixture.sh <prelude|minimal|keep_platforms|custom_platform> <dest_dir> [--git]
set -euo pipefail

FIXTURE="${1:?fixture name required}"
DEST="${2:?destination directory required}"
INIT_GIT="${3:-}"
FIXTURES_DIR="$(cd "$(dirname "$0")/fixtures" && pwd)"

rm -rf "$DEST"
mkdir -p "$DEST"
cp -R "$FIXTURES_DIR/$FIXTURE/." "$DEST/"
cp "$FIXTURES_DIR/common/defs.bzl" "$DEST/defs.bzl"
if [ "$FIXTURE" = "keep_platforms" ] || [ "$FIXTURE" = "custom_platform" ]; then
  cp -R "$FIXTURES_DIR/common/platforms" "$DEST/platforms"
fi
# Unique per-run salt ensures the first build misses the cache so cold -> warm is genuinely tested.
printf 'salt-%s-%s-%s\n' "$FIXTURE" "${GITHUB_RUN_ID:-local}" "${GITHUB_RUN_ATTEMPT:-1}" > "$DEST/salt.txt"

if [ "$INIT_GIT" = "--git" ]; then
  printf 'buck-out/\n' > "$DEST/.gitignore"
  git -C "$DEST" init -q
  git -C "$DEST" add .
  git -C "$DEST" -c user.name=CI -c user.email=ci@example.com commit -q -m "init"
fi
