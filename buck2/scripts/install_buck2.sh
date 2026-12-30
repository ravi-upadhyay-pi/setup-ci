#!/usr/bin/env bash
# Installs the requested Buck2 release binary into ~/.local/bin if not restored from cache.
set -euo pipefail

resolve_buck2_target() {
  case "$(uname -s):$(uname -m)" in
    Linux:x86_64) echo "x86_64-unknown-linux-gnu" ;;
    Linux:aarch64|Linux:arm64) echo "aarch64-unknown-linux-gnu" ;;
    Darwin:x86_64) echo "x86_64-apple-darwin" ;;
    Darwin:arm64) echo "aarch64-apple-darwin" ;;
    *) echo "::error::Unsupported platform: $(uname -s):$(uname -m)" >&2; exit 1 ;;
  esac
}

ensure_zstd() {
  command -v zstd >/dev/null 2>&1 && return 0
  if [ "$(uname -s)" = "Linux" ]; then
    sudo apt-get update
    sudo apt-get install -y --no-install-recommends zstd
  else
    brew install zstd
  fi
}

main() {
  mkdir -p "$HOME/.local/bin"
  if [ "${CACHE_HIT:-}" != "true" ] || [ ! -x "$HOME/.local/bin/buck2" ]; then
    local target
    target=$(resolve_buck2_target)
    ensure_zstd
    # Stream directly through zstd so no temporary archive is written to disk.
    curl -fsSL "https://github.com/facebook/buck2/releases/download/${BUCK2_VERSION}/buck2-${target}.zst" \
      | zstd -dfq -o "$HOME/.local/bin/buck2"
    chmod +x "$HOME/.local/bin/buck2"
  fi
  echo "$HOME/.local/bin" >> "$GITHUB_PATH"
  # Silence 7-second "Waiting on ..." keepalive spam in non-TTY CI logs while keeping
  # BUILD SUCCEEDED, test summaries, and full action error output.
  if [ -z "${BUCK_VERBOSE:-}" ]; then
    echo "BUCK_VERBOSE=success" >> "$GITHUB_ENV"
  fi
  "$HOME/.local/bin/buck2" --version
}

main "$@"
