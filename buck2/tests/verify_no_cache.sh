#!/usr/bin/env bash
# Verifies `enable-cache: 'false'` installed Buck2 without creating cache files or starting bazel-remote.
set -euo pipefail

buck2 --version
test ! -e /tmp/buck2.zst
test ! -e .buckconfig.local
test ! -e .buck2-ci-cache
! curl -fsS http://127.0.0.1:8981/status >/dev/null 2>&1
