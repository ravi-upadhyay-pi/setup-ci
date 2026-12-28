#!/usr/bin/env bash
# Verifies `enable-cache: 'false'` installed Buck2 without creating cache files or starting daemons.
set -euo pipefail

buck2 --version
test ! -e "$HOME/.local/bin/buck2.download"
test ! -e .buckconfig.local
test ! -e .buck2-ci-cache
! curl -fsS http://127.0.0.1:8981/status >/dev/null 2>&1
! curl -fsS http://127.0.0.1:8982/_health >/dev/null 2>&1
