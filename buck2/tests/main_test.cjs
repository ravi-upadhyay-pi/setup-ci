'use strict';
// Tests for the action's JavaScript entry point. Run with `node --test buck2/tests/main_test.cjs`.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gzipSync } = require('node:zlib');
const MAIN = path.resolve(__dirname, '../scripts/main.cjs');
const ACTION_DIR = path.resolve(__dirname, '..');
const { main } = require(MAIN);

/** Points `HOME` and `GITHUB_STATE` at a directory of the test's own and unsets `PACKCACHE_BIN`. */
function useTempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-ci-main-'));
  Object.assign(process.env, { HOME: home, GITHUB_STATE: path.join(home, 'state') });
  delete process.env.PACKCACHE_BIN;
  t.after(() => fs.rmSync(home, { recursive: true }));
  return home;
}

/** Serves `responses` in order from a localhost release and returns its URL and the requested paths. */
async function serveRelease(t, responses) {
  const paths = [];
  const server = http.createServer((req, res) => {
    const { status, body } = responses[paths.length];
    paths.push(req.url);
    res.writeHead(status).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { url: `http://127.0.0.1:${server.address().port}`, paths };
}

/** Returns a shell script that records its arguments in `$HOME/args` and exits with `status`. */
function fakePackcache(status) {
  return `#!/bin/sh\necho "$@" > "$HOME/args"\nexit ${status}\n`;
}

test('main_download_installsAndRunsExecutable', async (t) => {
  const home = useTempHome(t);
  const { url, paths } = await serveRelease(t, [{ status: 200, body: gzipSync(fakePackcache(0)) }]);

  const status = await main(url);

  const bin = path.join(home, '.local/bin/packcache');
  assert.equal(status, 0);
  assert.deepEqual(paths, [`/packcache-${process.platform}-${process.arch}.gz`]);
  assert.equal(fs.statSync(bin).mode & 0o777, 0o755);
  assert.equal(fs.readFileSync(path.join(home, 'args'), 'utf8'), `main ${ACTION_DIR}\n`);
  assert.equal(fs.readFileSync(process.env.GITHUB_STATE, 'utf8'), `packcache_bin=${bin}\n`);
});

test('main_missingAsset_retriesDownload', async (t) => {
  useTempHome(t);
  const { url, paths } = await serveRelease(t, [{ status: 404 }, { status: 200, body: gzipSync(fakePackcache(0)) }]);

  const status = await main(url);

  assert.equal(status, 0);
  assert.equal(paths.length, 2);
});

test('main_corruptGzip_failsWithoutLeavingFiles', async (t) => {
  const home = useTempHome(t);
  const damaged = gzipSync(fakePackcache(0));
  damaged[damaged.length - 8] ^= 0xff;
  const { url } = await serveRelease(t, [{ status: 200, body: damaged }]);

  await assert.rejects(main(url), /incorrect data check/);

  assert.deepEqual(fs.readdirSync(home, { recursive: true }), []);
});

test('main_packcacheBin_runsItWithoutDownloading', async (t) => {
  const home = useTempHome(t);
  process.env.PACKCACHE_BIN = path.join(home, 'custom-packcache');
  fs.writeFileSync(process.env.PACKCACHE_BIN, fakePackcache(0), { mode: 0o755 });
  const { url, paths } = await serveRelease(t, []);

  const status = await main(url);

  assert.equal(status, 0);
  assert.deepEqual(paths, []);
  assert.equal(fs.readFileSync(process.env.GITHUB_STATE, 'utf8'), `packcache_bin=${process.env.PACKCACHE_BIN}\n`);
});

test('mainScript_packcacheFails_passesExitStatusOnQuietly', (t) => {
  const home = useTempHome(t);
  process.env.PACKCACHE_BIN = path.join(home, 'failing-packcache');
  fs.writeFileSync(process.env.PACKCACHE_BIN, fakePackcache(3), { mode: 0o755 });

  const { status, stdout } = spawnSync(process.execPath, [MAIN], { encoding: 'utf8' });

  assert.equal(status, 3);
  assert.equal(stdout, '');
});
