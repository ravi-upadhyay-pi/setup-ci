#!/usr/bin/env bash
# Installs the requested bazel-remote binary into ~/.local/bin if not restored from cache.
set -euo pipefail

resolve_bazel_remote_platform() {
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64) echo "linux-amd64" ;;
    Linux:aarch64|Linux:arm64) echo "linux-arm64" ;;
    Darwin:x86_64) echo "darwin-amd64" ;;
    Darwin:arm64) echo "darwin-arm64" ;;
    *) echo "::error::Unsupported platform: $(uname -s):$(uname -m)" >&2; exit 1 ;;
  esac
}

main() {
  mkdir -p "$HOME/.local/bin"
  if [ "${CACHE_HIT:-}" != "true" ] || [ ! -x "$HOME/.local/bin/bazel-remote" ]; then
    local platform
    platform=$(resolve_bazel_remote_platform)
    curl -fsSL "https://github.com/buchgr/bazel-remote/releases/download/v${BAZEL_REMOTE_VERSION}/bazel-remote-${BAZEL_REMOTE_VERSION}-${platform}" \
      -o "$HOME/.local/bin/bazel-remote"
    chmod +x "$HOME/.local/bin/bazel-remote"
  fi
}

main "$@"
