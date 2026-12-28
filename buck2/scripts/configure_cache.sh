#!/usr/bin/env bash
# Starts a loopback bazel-remote daemon and wires Buck2's runner-local .buckconfig.local to it.
set -euo pipefail

STATUS_URL="http://127.0.0.1:8981/status"

main() {
  if [ ! -f "$WORKDIR/.buckconfig" ]; then
    echo "::error::No .buckconfig found in '$WORKDIR'; run actions/checkout before setup-ci/buck2 or set working-directory."
    exit 1
  fi
  if [ -z "$EXEC_PLATFORMS" ]; then
    echo "::error::execution-platforms must be 'auto', 'keep', or a Buck2 target label."
    exit 1
  fi
  case "${SAVE_CACHE:-default-branch}" in
    default-branch|always|never) ;;
    *) echo "::error::save-cache must be 'default-branch', 'always', or 'never' (got '$SAVE_CACHE')."; exit 1 ;;
  esac
  start_bazel_remote
  local excludes=('.buckconfig.local')
  if [ "$EXEC_PLATFORMS" = "auto" ]; then
    stage_helper_cell
    excludes+=('.buck2-ci-cache/')
  fi
  append_buckconfig_local
  exclude_ci_paths "${excludes[@]}"
}

# Launches bazel-remote on loopback (gRPC :8980 for Buck2 REAPI, HTTP :8981 for health check).
start_bazel_remote() {
  mkdir -p /tmp/buck2-re-cache
  curl -fsS "$STATUS_URL" >/dev/null 2>&1 && return 0
  "$HOME/.local/bin/bazel-remote" \
    --dir=/tmp/buck2-re-cache \
    --max_size="$MAX_CACHE_GB" \
    --grpc_address=127.0.0.1:8980 \
    --http_address=127.0.0.1:8981 \
    </dev/null >/tmp/bazel-remote.log 2>&1 &
  for _ in $(seq 1 100); do
    curl -fsS "$STATUS_URL" >/dev/null 2>&1 && return 0
    sleep 0.1
  done
  echo "::error::bazel-remote failed to start"
  cat /tmp/bazel-remote.log || true
  exit 1
}

# Copies the matching execution-platform cell (prelude vs minimal) into the repo root.
# Buck2 requires every cell to live under the project root directory.
stage_helper_cell() {
  local variant="minimal"
  if grep -Eq '^[[:space:]]*prelude[[:space:]]*=' "$WORKDIR/.buckconfig"; then
    variant="prelude"
  fi
  rm -rf "$WORKDIR/.buck2-ci-cache"
  cp -R "$ACTION_PATH/platform/$variant" "$WORKDIR/.buck2-ci-cache"
}

# Appends REAPI cache settings to Buck2's auto-loaded .buckconfig.local overlay idempotently.
append_buckconfig_local() {
  local local_cfg="$WORKDIR/.buckconfig.local"
  grep -Fq '[buck2_re_client]' "$local_cfg" 2>/dev/null && return 0
  [ -s "$local_cfg" ] && printf '\n' >> "$local_cfg"
  case "$EXEC_PLATFORMS" in
    auto)
      cat >> "$local_cfg" <<'EOF'
[cells]
buck2_ci_cache = .buck2-ci-cache
[build]
execution_platforms = buck2_ci_cache//:default
EOF
      ;;
    keep) ;;
    *)
      printf '[build]\nexecution_platforms = %s\n' "$EXEC_PLATFORMS" >> "$local_cfg"
      ;;
  esac
  cat >> "$local_cfg" <<'EOF'
[buck2]
default_allow_cache_upload = true
[buck2_re_client]
address = grpc://127.0.0.1:8980
tls = false
EOF
}

# Hides CI-generated paths in Git's runner-local exclude file so `git status` stays clean.
exclude_ci_paths() {
  local exclude_file
  exclude_file=$(git -C "$WORKDIR" rev-parse --git-path info/exclude 2>/dev/null) || return 0
  case "$exclude_file" in
    /*) ;;
    *) exclude_file="$WORKDIR/$exclude_file" ;;
  esac
  mkdir -p "$(dirname "$exclude_file")"
  for entry in "$@"; do
    grep -Fxq "$entry" "$exclude_file" 2>/dev/null || printf '%s\n' "$entry" >> "$exclude_file"
  done
}

main "$@"
