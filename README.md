# setup-ci

Reusable GitHub Actions for Buck2 CI builds with REAPI caching via `packcache/` — a pure-Blood SQLite + chunked packfile REAPI HTTP cache proxy backed by GitHub Actions Cache v2.

## Actions

### `buck2/`

Installs Buck2 (cached via GitHub Actions Cache v2) and optionally starts a localhost `bazel-remote` REAPI action cache + CAS backed by the Blood `packcache` HTTP proxy (`packcache/`).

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
| `cache-key-prefix` | `buck2-re` | Cache key prefix for the REAPI cache. |
| `enable-cache` | `true` | Set to `'false'` to install Buck2 only, without `packcache` or `bazel-remote`. |
| `save-cache` | `default-branch` | When to persist cache updates to GitHub Actions: `'default-branch'` (save only on default-branch pushes; restore-only on PRs), `'always'`, or `'never'`. |
| `execution-platforms` | `auto` | Execution platform mode: `'auto'`, `'keep'`, or a Buck2 target label (e.g. `//platforms:ci`). |
| `max-cache-gb` | `4` | Max on-disk cache size in GiB for `bazel-remote` LRU eviction. |
| `working-directory` | `.` | Buck2 project root containing `.buckconfig`. |

#### How caching works

When `enable-cache: 'true'`, the action runs the Blood `packcache serve` proxy (`packcache/`) behind `bazel-remote --http_proxy.url`:

- Restores a compact zstd-compressed `index.sqlite` (`pkg/bsqlite`) in 1 Twirp call at startup, holding all Action Cache protobufs (`ac_blobs`) inline and indexing every CAS blob by `(pack_id, chunk_id, offset, length)`.
- Serves `GET`/`HEAD /ac/*` and `HEAD /cas(.v2)/*` locally in `< 0.1 ms` with zero network calls.
- Serves `GET /cas(.v2)/*` via byte-range (`Range: bytes=start-end`, HTTP `206`) reads against immutable Azure Blob packfiles (`1` Twirp call per packfile per job), unpacking all sibling blobs in the fetched `~2 MiB` chunk into a local read-ahead cache.
- On `POST /_flush` (run automatically in the action's `post` hook), parses REAPI `ActionResult`/`Tree` protobufs to coalesce small blobs bottom-up by Buck2 package cohort into `~2 MiB` chunks, isolates large blobs (`>= 2 MiB`), uploads only new delta packfiles (`<= 32 MiB`) and the updated `index.sqlite`, compacts fragmented small packs into hot (`read_seq`-ordered) and cold tiers, and prints detailed telemetry including a CAS blob size histogram.

#### Execution platform modes

- **`auto`** (default): Stages `.buck2-ci-cache/` (auto-selecting the `prelude` or minimal variant from `.buckconfig`) and points `[build] execution_platforms` at `buck2_ci_cache//:default`.
- **`keep`**: Starts `bazel-remote` and writes `[buck2] default_allow_cache_upload = true` plus `[buck2_re_client]` without creating `.buck2-ci-cache/` or overriding `[build] execution_platforms`.
- **`<target>`** (any other non-empty label, e.g. `//platforms:ci`): Same as `keep`, plus sets `[build] execution_platforms = <target>` in `.buckconfig.local` without injecting `.buck2-ci-cache/`.

#### Notes

- Run `actions/checkout` before this action so `.buckconfig` is present.
- With the default `save-cache: default-branch`, PR runs only read the default branch's cache. Make sure a workflow runs on `push: branches: [main]` so that the default branch fills it.
- If a later step also writes to `.buckconfig.local`, append (`>> .buckconfig.local`) instead of overwriting (`>`).

#### How the action is built

GitHub gives cache credentials only to JavaScript actions, so `buck2/scripts/main.cjs` and `post.cjs` are thin shims around the `packcache` binary. `main.cjs` downloads the binary for the runner from the [`packcache-latest`](https://github.com/ravi-upadhyay-pi/setup-ci/releases/tag/packcache-latest) release (or uses the one named by the `PACKCACHE_BIN` environment variable) and runs it:

- `packcache main` installs `buck2` and `bazel-remote`, starts both daemons, and configures the Buck2 project.
- `packcache serve` is the REAPI cache proxy.
- `packcache post` saves the cache and stops the daemons.

Supported runners: Linux x64, Linux arm64, and macOS arm64. Linux binaries are built on Ubuntu 24.04 and need its glibc or a newer one, so `ubuntu-22.04` runners are not supported.

## Development

```sh
buck2 build //packcache/...
buck2 test //packcache/...
node --test buck2/tests/main_test.cjs
```

### Continuous release

There are no versions to bump. Every push to `main` that changes `packcache/`, `.buckconfig` or the release workflow runs `.github/workflows/release.yml`, which builds all three platforms and then replaces the files of the single rolling `packcache-latest` release and moves its tag to that commit. Users of `setup-ci/buck2@main` get the new binary on their next run.

### Self-hosted CI

Presubmit builds and tests `packcache` with the published `setup-ci/buck2@main` action, so this repository is also a user of its own action. The jobs that test `./buck2` then set `PACKCACHE_BIN` to the binary built from the change, so a pull request is always tested with its own `packcache` rather than the released one.
