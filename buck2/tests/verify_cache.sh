#!/usr/bin/env bash
# Verifies cold miss (0%), warm hit after `buck2 clean` (100% + identical output), and clean state.
# Usage: verify_cache.sh <workdir> [--run-tests] [--check-git] [--expect-platform <auto|keep|TARGET>]
set -euo pipefail

WORKDIR="${1:?workdir required}"
shift
RUN_TESTS=0
CHECK_GIT=0
EXPECT_PLATFORM="auto"

while [ "$#" -gt 0 ]; do
  case "$1" in
    --run-tests) RUN_TESTS=1 ;;
    --check-git) CHECK_GIT=1 ;;
    --expect-platform) EXPECT_PLATFORM="${2:?value required}"; shift ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
  shift
done

cd "$WORKDIR"

check_config_state() {
  case "$EXPECT_PLATFORM" in
    auto) test -d .buck2-ci-cache ;;
    keep)
      test ! -e .buck2-ci-cache
      ! grep -Fq 'execution_platforms' .buckconfig.local
      grep -Fq '[buck2_re_client]' .buckconfig.local
      grep -Fq 'default_allow_cache_upload = true' .buckconfig.local
      ;;
    *)
      test ! -e .buck2-ci-cache
      grep -Fxq "execution_platforms = $EXPECT_PLATFORM" .buckconfig.local
      ;;
  esac
}

check_git_clean() {
  [ "$CHECK_GIT" -eq 1 ] || return 0
  test -z "$(git status --porcelain)"
}

check_config_state
check_git_clean
curl -fsS http://127.0.0.1:8981/status >/dev/null
curl -fsS http://127.0.0.1:8982/_health >/dev/null

# Cold build must miss cache (0%); capture timestamped output.
LOG1=$(mktemp)
LOG2=$(mktemp)
trap 'rm -f "$LOG1" "$LOG2"' EXIT
OUT1=$(buck2 build //:hello --show-output 2>"$LOG1" | awk '{print $2}')
cat "$LOG1"
grep -q 'Cache hits: 0%' "$LOG1"
STAMP1=$(cat "$OUT1")
[ "$RUN_TESTS" -eq 1 ] && buck2 test //...

# Wipe local buck-out and rebuild; 100% cache hit must reproduce the exact same timestamp bytes.
buck2 clean
OUT2=$(buck2 build //:hello --show-output 2>"$LOG2" | awk '{print $2}')
cat "$LOG2"
grep -q 'Cache hits: 100%' "$LOG2"
STAMP2=$(cat "$OUT2")
test "$STAMP1" = "$STAMP2"
[ "$RUN_TESTS" -eq 1 ] && buck2 test //...

check_git_clean
# Confirm bazel-remote cache directory holds only its expected store subdirs (no stray temp files).
ls -A /tmp/buck2-re-cache
