# setup-ci

Reusable GitHub Actions for Buck2 (and planned Bazel) CI builds with REAPI caching.

## Actions

### `buck2/`

Installs Buck2 (cached via `actions/cache@v4`) and optionally starts a loopback `bazel-remote` REAPI action cache + CAS persisted across CI runs via `actions/cache@v4`.

No repository `.buckconfig` changes are required for standard setups: CI caching is wired solely through a runner-local `.buckconfig.local` (and optional `.buck2-ci-cache/` cell), both excluded via `.git/info/exclude` so local developer builds and `git status` stay untouched.

#### Usage

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: ravi-upadhyay-pi/setup-ci/buck2@main
  - run: |
      buck2 build //...
      buck2 test //...
```

#### Inputs

| Input | Default | Description |
|---|---|---|
| `buck2-version` | `2026-12-15` | Buck2 release tag to install. |
| `bazel-remote-version` | `2.6.4` | `bazel-remote` version (without leading `v`). |
| `cache-key-prefix` | `buck2-re` | Cache key prefix for the REAPI cache directory. |
| `enable-cache` | `true` | Set to `'false'` to install Buck2 only, without `bazel-remote`. |
| `save-cache` | `default-branch` | When to upload `/tmp/buck2-re-cache` to GitHub Actions cache: `'default-branch'` (save only on default-branch pushes; restore-only on PRs), `'always'`, or `'never'`. |
| `execution-platforms` | `auto` | Execution platform mode: `'auto'`, `'keep'`, or a Buck2 target label (e.g. `//platforms:ci`). |
| `max-cache-gb` | `4` | Max on-disk cache size in GiB for `bazel-remote` LRU eviction. |
| `working-directory` | `.` | Buck2 project root containing `.buckconfig`. |

#### Execution platform modes

- **`auto`** (default): Stages `.buck2-ci-cache/` (auto-selecting the `prelude` or minimal variant from `.buckconfig`) and points `[build] execution_platforms` at `buck2_ci_cache//:default`.
- **`keep`**: Starts `bazel-remote` and writes `[buck2] default_allow_cache_upload = true` plus `[buck2_re_client]` without creating `.buck2-ci-cache/` or overriding `[build] execution_platforms`. Use this for multi-platform repos whose own execution platforms set `remote_cache_enabled = True` and `allow_cache_uploads = True`.
- **`<target>`** (any other non-empty label, e.g. `//platforms:ci`): Same as `keep`, plus sets `[build] execution_platforms = <target>` in `.buckconfig.local` without injecting `.buck2-ci-cache/`.

#### Notes

- Run `actions/checkout` before this action so `.buckconfig` is present.
- With the default `save-cache: default-branch`, PR runs restore from the default branch's cache without uploading duplicate per-PR copies. Make sure a workflow runs on `push: branches: [main]` (or postsubmit) so the default branch populates the shared cache.
- If a later step also writes to `.buckconfig.local`, append (`>> .buckconfig.local`) instead of overwriting (`>`).
- Supports both repos using `prelude` (`prelude//platforms:default`) and minimal Buck2 repos without `prelude`.

### `bazel/` (planned)

Reusable Bazel CI setup sharing the same REAPI caching conventions is planned in a follow-up PR.
