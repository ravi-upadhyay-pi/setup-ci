# setup-ci

Reusable GitHub Action for [Weld](https://github.com/ravi-upadhyay-pi/weld) CI builds with graph snapshot persistence and optional `reapi-cache` REAPI v2 caching backed by GitHub Actions cache.

## Actions

### `weld/`

Installs the `weld` binary (pure Node 24 stdlib, zero `npm` dependencies), optionally restores and saves Weld graph snapshots via GitHub Actions Cache v2 (`ACTIONS_RESULTS_URL`), and optionally starts a loopback `reapi-cache` REAPI v2 server wired through a runner-local `.weld.local`.

All CI-generated files (`.weld.local`, `weld-out`, `.weld-ci`) are excluded via `.git/info/exclude` so `git status` stays clean and repository configs stay untouched.

The default release is Weld 0.3.0. It reads Weldlang rules and a unified `BUILD` file with `repo(...)`. Snapshot versions are isolated by the Weld release and graph format.

#### Usage

```yaml
steps:
  - uses: actions/checkout@v4
  - uses: ravi-upadhyay-pi/setup-ci/weld@main
    env:
      POST_JOB_STATUS: ${{ job.status }}
  - run: |
      weld build //...
      weld test //...
```

#### Inputs

| Input | Default | Description |
|---|---|---|
| `weld-version` | `v0.3.0` | Release tag in `weld-repo` to install. |
| `weld-repo` | `ravi-upadhyay-pi/weld` | GitHub repository hosting Weld releases. |
| `weld-sha256` | `''` | Pinned SHA-256 for `weld`. Defaults to verifying the platform checksum from `SHA256SUMS.txt` in the release. |
| `reapi-cache-version` | `reapi-cache-latest` | Release tag in `reapi-cache-repo` to install when REAPI caching is enabled. |
| `reapi-cache-repo` | `ravi-upadhyay-pi/reapi-cache` | GitHub repository hosting `reapi-cache` releases. |
| `enable-cache` | `true` | Enables Weld graph snapshot restore/save and optional `reapi-cache` REAPI v2 caching. |
| `enable-reapi` | `auto` | `'auto'` starts `reapi-cache` when the release asset and `ACTIONS_RESULTS_URL` are available; `'true'` requires it; `'false'` uses graph snapshot + local CAS only. |
| `reapi-pack-validation` | `lazy` | `'lazy'` skips eager per-pack GHA metadata probes on `GetActionResult` and read-only `FindMissingBlobs` (relying on Weld eviction recovery); `'eager'` validates every referenced pack before returning hits. |
| `save-cache` | `default-branch` | `'default-branch'` writes only on trusted default-branch events (`push`, `schedule`, `workflow_dispatch`); `'always'` allows same-repo branch/PR writes while still blocking forks, `pull_request_target`, and `merge_group`; `'never'` disables writes. |
| `cache-key-prefix` | `weld-graph` | Prefix for Weld graph snapshot cache keys. |
| `working-directory` | `.` | Repository root containing `BUILD`. |

#### Notes

- Run `actions/checkout` before this action so Git metadata and `BUILD` are available.
- Set `POST_JOB_STATUS: ${{ job.status }}` on the action step to enable graph snapshot uploads; the `post` step fails closed when `POST_JOB_STATUS` is unset or not `'success'` so failed jobs never publish graph snapshots, while still flushing and stopping `reapi-cache` on non-cancelled runs.
- Stale, missing, or incompatible graph snapshots never fail CI; the action logs a notice and continues with a cold build.
