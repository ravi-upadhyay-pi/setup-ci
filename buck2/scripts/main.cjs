'use strict';
// Entry point of the `setup-ci/buck2` action. GitHub gives cache credentials only to JavaScript actions,
// so this shim fetches the released `packcache` binary and lets `packcache main` do everything else.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { gunzipSync } = require('node:zlib');
const RELEASE_URL = 'https://github.com/ravi-upadhyay-pi/setup-ci/releases/download/packcache-latest';
const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-arm64'];
/** Downloads `url`, retrying because updating the rolling release briefly removes each file. */
async function download(url) {
  for (let attempt = 1; ; attempt++) {
    const resp = await fetch(url).catch((err) => ({ status: err.message }));
    if (resp.ok) return resp.arrayBuffer();
    if (attempt === 4) throw new Error(`Cannot download packcache from ${new URL(url).host}: ${resp.status}`);
    await sleep(1000 * attempt);
  }
}
/** Installs the gzipped executable at `url` as `bin`. Gzip's checksum rejects damaged downloads. */
async function install(url, bin) {
  const partial = `${bin}.${process.pid}.tmp`;
  const executable = gunzipSync(await download(url));
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  try {
    fs.writeFileSync(partial, executable, { mode: 0o755 });
    fs.renameSync(partial, bin);
  } finally {
    fs.rmSync(partial, { force: true });
  }
}
/** Runs `packcache main` from `PACKCACHE_BIN`, or else from the release, and returns its exit status. */
async function main(releaseUrl = RELEASE_URL) {
  const platform = `${process.platform}-${process.arch}`;
  const bin = process.env.PACKCACHE_BIN || path.join(process.env.HOME, '.local/bin/packcache');
  if (!process.env.PACKCACHE_BIN) {
    if (!PLATFORMS.includes(platform)) throw new Error(`Unsupported platform: ${platform}`);
    await install(`${releaseUrl}/packcache-${platform}.gz`, bin);
  }
  fs.appendFileSync(process.env.GITHUB_STATE, `packcache_bin=${bin}\n`);
  const { error, status } = spawnSync(bin, ['main', path.resolve(__dirname, '..')], { stdio: 'inherit' });
  if (error) throw error;
  return status ?? 1;
}
module.exports = { main };
if (require.main === module) {
  main().catch((err) => {
    console.log(`::error::${err.message}`);
    return 1;
  }).then((status) => { process.exitCode = status; });
}
