import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { gzipSync } from 'node:zlib';

import { restoreCacheBlob, saveCacheBlob } from '../gha_cache.mjs';
import {
  DEFAULT_EXCLUDES,
  appendEnv,
  buildGraphCacheKey,
  computeCacheVersion,
  buildGraphRestorePrefix,
  downloadToFile,
  ensureGitExcluded,
  extractSavedCommit,
  graphDbPath,
  isProcessAlive,
  parsePackValidationMode,
  renderLocalConfig,
  releaseChecksum,
  resolveBinaryName,
  resolvePlatformAsset,
  resolveReapiCacheAsset,
  sendSignal,
  shouldSaveCache,
} from '../lib.mjs';
import { runMain } from '../main.mjs';
import { runPost } from '../post.mjs';

function cacheWeldRelease(binDir, platform = process.platform, arch = process.arch) {
  const digest = createHash('sha256').update(readFileSync(join(binDir, resolveBinaryName('weld', platform)))).digest('hex');
  writeFileSync(join(binDir, '.weld-version'), 'ravi-upadhyay-pi/weld@v0.5.0\n');
  writeFileSync(join(binDir, '.weld-version.sha256'), `${digest}  ${resolvePlatformAsset(platform, arch)}\n`);
}

const tempDirs = [];
const activeServers = [];
const spawnedPids = [];

afterEach(async () => {
  while (spawnedPids.length > 0) {
    sendSignal(spawnedPids.pop(), 'SIGKILL');
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

test('resolvePlatformAsset_supportedPlatforms_returnsExpectedNames', () => {
  // Arrange: supported platform and architecture pairs.
  const cases = [
    ['linux', 'x64', 'weld-linux-x86_64'],
    ['linux', 'arm64', 'weld-linux-aarch64'],
    ['darwin', 'arm64', 'weld-macos-aarch64'],
    ['win32', 'x64', 'weld-windows-x86_64.exe'],
  ];

  // Act: resolve asset names for each pair.
  const actual = cases.map(([platform, arch]) => resolvePlatformAsset(platform, arch));

  // Assert: each pair maps to the expected release asset.
  assert.deepEqual(
    actual,
    cases.map(([, , expected]) => expected),
  );
});

test('resolvePlatformAsset_unsupportedPlatform_throwsError', () => {
  // Arrange: unsupported Windows ARM64 platform.
  const platform = 'win32';
  const arch = 'arm64';

  // Act: invoke asset resolution.
  const invoke = () => resolvePlatformAsset(platform, arch);

  // Assert: clear error naming the unsupported platform.
  assert.throws(invoke, /Unsupported platform for Weld: win32\/arm64/);
});

test('resolveBinaryName_windowsAndPosix_appendsExeOnlyOnWindows', () => {
  // Arrange: base binary name with Windows and Linux platforms.
  const baseName = 'weld';

  // Act: resolve executable names on both platforms.
  const windowsName = resolveBinaryName(baseName, 'win32');
  const linuxName = resolveBinaryName(baseName, 'linux');

  // Assert: .exe is appended only on Windows.
  assert.equal(windowsName, 'weld.exe');
  assert.equal(linuxName, 'weld');
});

test('parsePackValidationMode_validValues_returnsNormalizedMode', () => {
  // Arrange: supported pack validation mode strings including whitespace and uppercase.
  const inputs = ['lazy', 'eager', ' EAGER ', ' Lazy '];

  // Act: parse each input value.
  const actual = inputs.map((input) => parsePackValidationMode(input));

  // Assert: modes normalize to lowercase canonical strings.
  assert.deepEqual(actual, ['lazy', 'eager', 'eager', 'lazy']);
});

test('parsePackValidationMode_invalidMode_throwsError', () => {
  // Arrange: unsupported pack validation mode.
  const invalidMode = 'strict';

  // Act: invoke pack validation mode parsing.
  const invoke = () => parsePackValidationMode(invalidMode);

  // Assert: throws a clear error naming valid modes.
  assert.throws(invoke, /reapi-pack-validation must be 'lazy' or 'eager' \(got 'strict'\)/);
});

test('resolveReapiCacheAsset_supportedPlatforms_returnsExpectedGzipNames', () => {
  // Arrange: supported reapi-cache platform and architecture pairs matching release/publish.mjs.
  const cases = [
    ['linux', 'x64', 'reapi-cache-linux-x64.gz'],
    ['linux', 'arm64', 'reapi-cache-linux-arm64.gz'],
    ['darwin', 'arm64', 'reapi-cache-darwin-arm64.gz'],
  ];

  // Act: resolve reapi-cache asset names.
  const actual = cases.map(([platform, arch]) => resolveReapiCacheAsset(platform, arch));

  // Assert: each pair maps to the expected gzipped release asset.
  assert.deepEqual(
    actual,
    cases.map(([, , expected]) => expected),
  );
});

test('resolveReapiCacheAsset_unsupportedPlatform_throwsError', () => {
  // Arrange: unsupported darwin/x64 pair for reapi-cache.
  const platform = 'darwin';
  const arch = 'x64';

  // Act: invoke reapi-cache asset resolution.
  const invoke = () => resolveReapiCacheAsset(platform, arch);

  // Assert: clear unsupported platform error.
  assert.throws(invoke, /Unsupported platform for reapi-cache: darwin\/x64/);
});

test('shouldSaveCache_neverModeOnDefaultBranch_returnsFalse', () => {
  // Arrange: default-branch push environment with save mode 'never'.
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };

  // Act: evaluate cache write policy.
  const allowed = shouldSaveCache('never', env);

  // Assert: writes are disabled.
  assert.equal(allowed, false);
});

test('shouldSaveCache_alwaysModeOnSameRepoPullRequest_returnsTrue', () => {
  // Arrange: same-repo pull request event with explicit save mode 'always'.
  const dir = createTempDir();
  const eventPath = join(dir, 'same-repo-pr.json');
  writeFileSync(
    eventPath,
    JSON.stringify({
      repository: { id: 100, full_name: 'owner/repo', default_branch: 'main' },
      pull_request: {
        head: { repo: { id: 100, full_name: 'owner/repo' } },
        base: { repo: { id: 100, full_name: 'owner/repo' } },
      },
    }),
    'utf8',
  );
  const env = {
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REF: 'refs/pull/42/merge',
    GITHUB_EVENT_PATH: eventPath,
  };

  // Act: evaluate cache write policy.
  const allowed = shouldSaveCache('always', env);

  // Assert: explicit always mode permits same-repo PR writes.
  assert.equal(allowed, true);
});

test('shouldSaveCache_alwaysModeOnForkOrUntrustedEvents_returnsFalse', () => {
  // Arrange: fork PR, deleted-fork PR, pull_request_target, merge_group, and corrupt event payload.
  const dir = createTempDir();
  const forkEventPath = join(dir, 'fork-pr.json');
  writeFileSync(
    forkEventPath,
    JSON.stringify({
      repository: { id: 100, full_name: 'owner/repo', default_branch: 'main' },
      pull_request: {
        head: { repo: { id: 200, full_name: 'attacker/repo' } },
        base: { repo: { id: 100, full_name: 'owner/repo' } },
      },
    }),
    'utf8',
  );
  const deletedForkPath = join(dir, 'deleted-fork.json');
  writeFileSync(
    deletedForkPath,
    JSON.stringify({
      repository: { id: 100, full_name: 'owner/repo', default_branch: 'main' },
      pull_request: { head: { repo: null }, base: { repo: { id: 100, full_name: 'owner/repo' } } },
    }),
    'utf8',
  );
  const corruptEventPath = join(dir, 'corrupt.json');
  writeFileSync(corruptEventPath, '{not-json', 'utf8');
  const cases = [
    { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/7/merge', GITHUB_EVENT_PATH: forkEventPath },
    { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/8/merge', GITHUB_EVENT_PATH: deletedForkPath },
    { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_REF: 'refs/heads/main' },
    { GITHUB_EVENT_NAME: 'merge_group', GITHUB_REF: 'refs/heads/gh-readonly-queue/main/pr-1-abc' },
    { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_PATH: corruptEventPath },
  ];

  // Act: evaluate cache write policy for every untrusted context even under 'always'.
  const results = cases.map((env) => shouldSaveCache('always', env));

  // Assert: all untrusted contexts fail closed.
  assert.deepEqual(results, [false, false, false, false, false]);
});

test('shouldSaveCache_defaultBranchModeOnMainPush_returnsTrue', () => {
  // Arrange: push to default branch with no event payload file.
  const env = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' };

  // Act: evaluate cache write policy.
  const allowed = shouldSaveCache('default-branch', env);

  // Assert: default-branch push permits writes.
  assert.equal(allowed, true);
});

test('shouldSaveCache_defaultBranchModeWithCustomDefaultBranch_matchesEventJson', () => {
  // Arrange: event payload specifying 'trunk' as repository default branch.
  const dir = createTempDir();
  const eventPath = join(dir, 'event.json');
  writeFileSync(eventPath, JSON.stringify({ repository: { default_branch: 'trunk' } }), 'utf8');
  const trunkEnv = {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/trunk',
    GITHUB_EVENT_PATH: eventPath,
  };
  const mainEnv = {
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_PATH: eventPath,
  };

  // Act: evaluate both branches against the custom default branch.
  const trunkAllowed = shouldSaveCache('default-branch', trunkEnv);
  const mainAllowed = shouldSaveCache('default-branch', mainEnv);

  // Assert: only the event default branch may write.
  assert.equal(trunkAllowed, true);
  assert.equal(mainAllowed, false);
});

test('shouldSaveCache_defaultBranchModeOnUntrustedEventsAndNonDefaultRefs_returnsFalse', () => {
  // Arrange: pull requests, pull_request_target, merge_group, comment/workflow events, and non-default refs.
  const cases = [
    { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/heads/main' },
    { GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_REF: 'refs/heads/main' },
    { GITHUB_EVENT_NAME: 'merge_group', GITHUB_REF: 'refs/heads/gh-readonly-queue/main/pr-1-abc' },
    { GITHUB_EVENT_NAME: 'merge_group', GITHUB_REF: 'refs/heads/main' },
    { GITHUB_EVENT_NAME: 'issue_comment', GITHUB_REF: 'refs/heads/main' },
    { GITHUB_EVENT_NAME: 'workflow_run', GITHUB_REF: 'refs/heads/main' },
    { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/feature/x' },
    { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/tags/v1.0.0' },
  ];

  // Act: evaluate default-branch cache write policy for each environment.
  const results = cases.map((env) => shouldSaveCache('default-branch', env));

  // Assert: every untrusted or non-default context is read-only.
  assert.deepEqual(results, cases.map(() => false));
});

test('shouldSaveCache_invalidMode_throwsError', () => {
  // Arrange: unrecognized save-cache mode string.
  const mode = 'sometimes';

  // Act: evaluate cache write policy.
  const invoke = () => shouldSaveCache(mode, {});

  // Assert: rejects invalid mode explicitly.
  assert.throws(invoke, /save-cache must be 'default-branch', 'always', or 'never'/);
});

test('renderLocalConfig_grpcAddressWithUpload_rendersValidWeldlang', () => {
  // Arrange: cleartext loopback REAPI endpoint with uploads enabled.
  const input = { remoteCacheAddress: 'grpc://127.0.0.1:43210', upload: true };

  // Act: render `.weld.local`.
  const config = renderLocalConfig(input);

  // Assert: matches Weld's `cache(...)` Weldlang schema with tls disabled.
  assert.equal(config, 'cache(endpoint: "grpc://127.0.0.1:43210", upload: true, tls: false)\n');
});

test('renderLocalConfig_tlsAddressReadOnly_enablesTlsAndDisablesUpload', () => {
  // Arrange: grpcs endpoint with upload disabled.
  const input = { remoteCacheAddress: 'grpcs://cache.example.com:443', upload: false };

  // Act: render `.weld.local`.
  const config = renderLocalConfig(input);

  // Assert: enables tls and keeps upload False.
  assert.equal(config, 'cache(endpoint: "grpcs://cache.example.com:443", upload: false, tls: true)\n');
});

test('ensureGitExcluded_repeatedCalls_staysIdempotentAndKeepsGitClean', () => {
  // Arrange: initialized Git repo containing CI-owned paths.
  const repoDir = initGitRepo();
  writeFileSync(join(repoDir, '.weld.local'), 'cache(endpoint: "grpc://127.0.0.1:8980", upload: true, tls: false)\n', 'utf8');
  writeFileSync(join(repoDir, 'weld-out'), 'placeholder', 'utf8');
  writeFileSync(join(repoDir, '.weld-ci'), 'placeholder', 'utf8');

  // Act: apply exclusions twice.
  const firstResult = ensureGitExcluded(repoDir, DEFAULT_EXCLUDES);
  const secondResult = ensureGitExcluded(repoDir, DEFAULT_EXCLUDES);
  const excludeContent = readFileSync(join(repoDir, '.git', 'info', 'exclude'), 'utf8');
  const gitStatus = execFileSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });

  // Assert: entries appear once and git status remains empty.
  assert.equal(firstResult, true);
  assert.equal(secondResult, true);
  assert.equal(gitStatus.trim(), '');
  for (const entry of DEFAULT_EXCLUDES) {
    assert.equal(excludeContent.split('\n').filter((line) => line === entry).length, 1);
  }
});

test('ensureGitExcluded_nonGitDirectory_returnsFalse', () => {
  // Arrange: plain directory without Git metadata.
  const plainDir = createTempDir();

  // Act: attempt to update `.git/info/exclude`.
  const result = ensureGitExcluded(plainDir, DEFAULT_EXCLUDES);

  // Assert: returns false cleanly without throwing.
  assert.equal(result, false);
});

test('buildGraphCacheKey_specialCharacters_sanitizesSegmentsAndExtractsCommit', () => {
  // Arrange: workflow name with spaces/slashes/commas and a 40-char commit SHA.
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const params = { prefix: 'weld,graph', os: 'Linux', arch: 'X64', workflow: 'CI / Presubmit', sha };

  // Act: build key, restore prefix, and parse saved commit back out.
  const restorePrefix = buildGraphRestorePrefix(params);
  const built = buildGraphCacheKey(params);
  const extracted = extractSavedCommit(built.key, restorePrefix);
  const nonSha = extractSavedCommit(`${restorePrefix}not-a-sha`, restorePrefix);

  // Assert: keys contain no commas and round-trip the commit SHA.
  assert.equal(built.restorePrefix, 'weld-graph-Linux-X64-CI-Presubmit-');
  assert.equal(built.key, `weld-graph-Linux-X64-CI-Presubmit-${sha}`);
  assert.equal(extracted, sha);
  assert.equal(nonSha, null);
});

test('downloadToFile_matchingSha256_writesExecutableAtomically', async () => {
  // Arrange: local HTTP server serving known payload bytes.
  const payload = Buffer.from('fake-weld-binary-payload');
  const expectedSha = sha256Hex(payload);
  const { url } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(payload);
  });
  const destPath = join(createTempDir(), 'bin', 'weld');

  // Act: download with matching SHA-256 expectation.
  await downloadToFile(url, destPath, { expectedSha256: expectedSha, retryDelayMs: 0 });

  // Assert: payload matches and executable bit is set.
  assert.deepEqual(readFileSync(destPath), payload);
  assert.equal(statSync(destPath).mode & 0o755, 0o755);
});

test('downloadToFile_gzipAssetWithSha256_verifiesArchiveAndDecompressesExecutable', async () => {
  // Arrange: local HTTP server serving a gzip-compressed binary payload.
  const binary = Buffer.from('#!/bin/sh\necho reapi-cache\n');
  const archive = gzipSync(binary);
  const expectedSha = sha256Hex(archive);
  const { url } = await startServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/gzip' });
    res.end(archive);
  });
  const destPath = join(createTempDir(), 'bin', 'reapi-cache');

  // Act: download with gunzip enabled and archive SHA-256 verification.
  await downloadToFile(url, destPath, {
    expectedSha256: expectedSha,
    gunzip: true,
    executable: true,
    retryDelayMs: 0,
  });

  // Assert: decompressed binary matches and is executable.
  assert.deepEqual(readFileSync(destPath), binary);
  assert.equal(statSync(destPath).mode & 0o755, 0o755);
});

test('downloadToFile_sha256Mismatch_rejectsImmediatelyWithoutDestination', async () => {
  // Arrange: local HTTP server counting requests and returning mismatched bytes.
  let requests = 0;
  const { url } = await startServer((req, res) => {
    requests += 1;
    res.writeHead(200);
    res.end('tampered-bytes');
  });
  const dir = createTempDir();
  const destPath = join(dir, 'weld');

  // Act: download expecting a different SHA-256 digest.
  const promise = downloadToFile(url, destPath, {
    expectedSha256: '0'.repeat(64),
    maxAttempts: 3,
    retryDelayMs: 0,
  });

  // Assert: fails on the first attempt and leaves no destination file.
  await assert.rejects(promise, /SHA-256 mismatch/);
  assert.equal(requests, 1);
  assert.equal(existsSync(destPath), false);
});

test('downloadToFile_transientServerError_retriesAndSucceeds', async () => {
  // Arrange: server returns 500 on first request and 200 on second request.
  let requests = 0;
  const { url } = await startServer((req, res) => {
    requests += 1;
    if (requests === 1) {
      res.writeHead(500);
      res.end('temporary failure');
      return;
    }
    res.writeHead(200);
    res.end('recovered-binary');
  });
  const destPath = join(createTempDir(), 'weld');

  // Act: download with 3 max attempts and zero delay.
  await downloadToFile(url, destPath, { maxAttempts: 3, retryDelayMs: 0 });

  // Assert: retried once and persisted recovered payload.
  assert.equal(requests, 2);
  assert.equal(readFileSync(destPath, 'utf8'), 'recovered-binary');
});

test('downloadToFile_httpNotFound_failsWithoutRetrying', async () => {
  // Arrange: server always responds with HTTP 404.
  let requests = 0;
  const { url } = await startServer((req, res) => {
    requests += 1;
    res.writeHead(404);
    res.end('missing');
  });
  const destPath = join(createTempDir(), 'reapi-cache');

  // Act: attempt download.
  const promise = downloadToFile(url, destPath, { maxAttempts: 3, retryDelayMs: 0 });

  // Assert: throws with statusCode 404 after a single request.
  await assert.rejects(promise, (error) => error.statusCode === 404);
  assert.equal(requests, 1);
});

test('downloadToFile_signedUrlFailure_redactsSasQueryFromError', async () => {
  // Arrange: server rejecting a signed URL containing a secret SAS query string.
  const { url } = await startServer((req, res) => {
    res.writeHead(403);
    res.end('forbidden');
  });
  const destPath = join(createTempDir(), 'graph.snapshot');

  // Act: attempt to download using a signed URL with secret query params.
  const promise = downloadToFile(`${url}/blob/1?se=2026&sig=top-secret-sas`, destPath, {
    executable: false,
    retryDelayMs: 0,
  });

  // Assert: error mentions HTTP 403 and blob path without leaking the SAS query.
  await assert.rejects(promise, (error) => {
    assert.match(error.message, /HTTP 403/);
    assert.equal(error.message.includes('top-secret-sas'), false);
    assert.equal(error.message.includes('se=2026'), false);
    return true;
  });
});

test('cacheV2_saveAndRestore_roundTripsBlobWithoutLeakingAuthHeader', async () => {
  // Arrange: mock GitHub Actions Cache v2 Twirp server plus signed blob endpoint.
  const store = new Map();
  let signedDownloadAuth = null;
  let signedUploadAuth = null;
  let blobTypeHeader = null;
  let finalizedSize = null;
  const { url: baseUrl } = await startServer(async (req, res) => {
    const body = await readRequestBuffer(req);
    if (req.url === '/twirp/github.actions.results.api.v1.CacheService/CreateCacheEntry') {
      const payload = JSON.parse(body.toString('utf8'));
      if (store.has(payload.key)) {
        res.writeHead(409);
        res.end('already_exists');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, signed_upload_url: `${baseUrl}/blob/${payload.key}?sig=upload-sas` }));
      return;
    }
    if (req.method === 'PUT' && req.url.startsWith('/blob/')) {
      signedUploadAuth = req.headers.authorization ?? null;
      blobTypeHeader = req.headers['x-ms-blob-type'];
      const key = new URL(req.url, baseUrl).pathname.slice('/blob/'.length);
      store.set(key, body);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.url === '/twirp/github.actions.results.api.v1.CacheService/FinalizeCacheEntryUpload') {
      const payload = JSON.parse(body.toString('utf8'));
      finalizedSize = payload.size_bytes;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entry_id: 7 }));
      return;
    }
    if (req.url === '/twirp/github.actions.results.api.v1.CacheService/GetCacheEntryDownloadURL') {
      const payload = JSON.parse(body.toString('utf8'));
      const matched = [...store.keys()].find(
        (key) => key === payload.key || payload.restore_keys.some((prefix) => key.startsWith(prefix)),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify(
          matched
            ? { ok: true, matched_key: matched, signed_download_url: `${baseUrl}/blob/${matched}?sig=download-sas` }
            : { ok: false },
        ),
      );
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/blob/')) {
      signedDownloadAuth = req.headers.authorization ?? null;
      const key = new URL(req.url, baseUrl).pathname.slice('/blob/'.length);
      res.writeHead(200);
      res.end(store.get(key));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const dir = createTempDir();
  const sourceFile = join(dir, 'graph.snapshot');
  const restoredFile = join(dir, 'restored.snapshot');
  const missingFile = join(dir, 'missing.snapshot');
  const content = Buffer.from('gzipped-sqlite-snapshot-data');
  writeFileSync(sourceFile, content);
  const env = { ACTIONS_RESULTS_URL: baseUrl, ACTIONS_RUNTIME_TOKEN: 'secret-token' };

  // Act: save once, attempt duplicate save, restore via prefix, and miss on unknown prefix.
  const saved = await saveCacheBlob({
    key: 'weld-graph-abc',
    version: 'v1',
    filePath: sourceFile,
    env,
    retryDelayMs: 0,
  });
  const duplicate = await saveCacheBlob({
    key: 'weld-graph-abc',
    version: 'v1',
    filePath: sourceFile,
    env,
    retryDelayMs: 0,
  });
  const restored = await restoreCacheBlob({
    key: 'weld-graph-def',
    restoreKeys: ['weld-graph-'],
    version: 'v1',
    destPath: restoredFile,
    env,
    retryDelayMs: 0,
  });
  const missed = await restoreCacheBlob({
    key: 'other-key',
    restoreKeys: ['other-'],
    version: 'v1',
    destPath: missingFile,
    env,
    retryDelayMs: 0,
  });

  // Assert: upload, string int64 size_bytes, duplicate conflict, prefix restore, miss, and auth isolation work.
  assert.deepEqual(saved, { saved: true, entryId: 7 });
  assert.deepEqual(duplicate, { saved: false, reason: 'already-exists' });
  assert.equal(blobTypeHeader, 'BlockBlob');
  assert.equal(finalizedSize, String(content.length));
  assert.equal(typeof finalizedSize, 'string');
  assert.deepEqual(restored, { matchedKey: 'weld-graph-abc' });
  assert.deepEqual(readFileSync(restoredFile), content);
  assert.equal(signedUploadAuth, null);
  assert.equal(signedDownloadAuth, null);
  assert.equal(missed, null);
});

test('cacheV2_camelCaseRepliesAndTwirpNotFound_handlesBothJsonSpellings', async () => {
  // Arrange: Twirp server replying with camelCase field names and Twirp 404 not_found on miss.
  const store = new Map();
  const { url: baseUrl } = await startServer(async (req, res) => {
    const body = await readRequestBuffer(req);
    if (req.url.endsWith('/CreateCacheEntry')) {
      const payload = JSON.parse(body.toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, signedUploadUrl: `${baseUrl}/blob/${payload.key}?sig=s` }));
      return;
    }
    if (req.method === 'PUT' && req.url.startsWith('/blob/')) {
      const key = new URL(req.url, baseUrl).pathname.slice('/blob/'.length);
      store.set(key, body);
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.url.endsWith('/FinalizeCacheEntryUpload')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entryId: '42' }));
      return;
    }
    if (req.url.endsWith('/GetCacheEntryDownloadURL')) {
      const payload = JSON.parse(body.toString('utf8'));
      const matched = [...store.keys()].find((key) => key === payload.key);
      if (!matched) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'not_found', msg: 'cache entry not found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ ok: true, matchedKey: matched, signedDownloadUrl: `${baseUrl}/blob/${matched}?sig=s` }),
      );
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/blob/')) {
      const key = new URL(req.url, baseUrl).pathname.slice('/blob/'.length);
      res.writeHead(200);
      res.end(store.get(key));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const dir = createTempDir();
  const srcPath = join(dir, 'src.gz');
  const dstPath = join(dir, 'dst.gz');
  writeFileSync(srcPath, 'camel-case-payload', 'utf8');
  const env = { ACTIONS_RESULTS_URL: baseUrl, ACTIONS_RUNTIME_TOKEN: 'token' };

  // Act: save, restore hit, and restore miss with camelCase Twirp replies.
  const saved = await saveCacheBlob({ key: 'k1', version: 'v1', filePath: srcPath, env, retryDelayMs: 0 });
  const restored = await restoreCacheBlob({ key: 'k1', version: 'v1', destPath: dstPath, env, retryDelayMs: 0 });
  const missed = await restoreCacheBlob({ key: 'missing', version: 'v1', destPath: dstPath, env, retryDelayMs: 0 });

  // Assert: camelCase URLs, matchedKey, entryId, and 404 not_found are all handled.
  assert.deepEqual(saved, { saved: true, entryId: '42' });
  assert.deepEqual(restored, { matchedKey: 'k1' });
  assert.equal(readFileSync(dstPath, 'utf8'), 'camel-case-payload');
  assert.equal(missed, null);
});

test('cacheV2_largePayloadExceedingSinglePutLimit_uploadsBlocksAndCommitsBlockList', async () => {
  // Arrange: mock Azure Blob block store verifying comp=block and comp=blocklist without auth headers.
  const stagedBlocks = new Map();
  let committedBytes = null;
  let finalizedSize = null;
  const authHeadersSeen = [];
  const { url: baseUrl } = await startServer(async (req, res) => {
    const body = await readRequestBuffer(req);
    const parsedUrl = new URL(req.url, baseUrl);
    if (parsedUrl.pathname.endsWith('/CreateCacheEntry')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, signedUploadUrl: `${baseUrl}/blob/large?sig=sas-secret` }));
      return;
    }
    if (req.method === 'PUT' && parsedUrl.pathname === '/blob/large') {
      authHeadersSeen.push(req.headers.authorization ?? null);
      const comp = parsedUrl.searchParams.get('comp');
      if (comp === 'block') {
        stagedBlocks.set(parsedUrl.searchParams.get('blockid'), body);
        res.writeHead(201);
        res.end();
        return;
      }
      if (comp === 'blocklist') {
        const xml = body.toString('utf8');
        const ids = [...xml.matchAll(/<Latest>([^<]+)<\/Latest>/g)].map((match) => match[1]);
        committedBytes = Buffer.concat(ids.map((id) => stagedBlocks.get(id)));
        res.writeHead(201);
        res.end();
        return;
      }
    }
    if (parsedUrl.pathname.endsWith('/FinalizeCacheEntryUpload')) {
      finalizedSize = JSON.parse(body.toString('utf8')).size_bytes;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entry_id: 11 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const dir = createTempDir();
  const payload = Buffer.from('0123456789A');
  const filePath = join(dir, 'large.snapshot');
  writeFileSync(filePath, payload);
  const env = { ACTIONS_RESULTS_URL: baseUrl, ACTIONS_RUNTIME_TOKEN: 'runtime-secret' };

  // Act: upload payload exceeding singleRequestLimitBytes using 4-byte blocks.
  const result = await saveCacheBlob({
    key: 'large-key',
    version: 'v1',
    filePath,
    env,
    singleRequestLimitBytes: 8,
    blockSizeBytes: 4,
    retryDelayMs: 0,
  });

  // Assert: uploaded 3 equal-length base64 blocks, committed exact bytes, finalized with string size, no auth leaked.
  assert.deepEqual(result, { saved: true, entryId: 11 });
  assert.equal(stagedBlocks.size, 3);
  for (const blockId of stagedBlocks.keys()) {
    assert.equal(blockId.length, 12);
    assert.equal(blockId.includes('='), false);
  }
  assert.deepEqual(committedBytes, payload);
  assert.equal(finalizedSize, '11');
  assert.deepEqual(authHeadersSeen, [null, null, null, null]);
});

test('cacheV2_createEntryRejectedAndUploadFailure_throwsRedactedErrors', async () => {
  // Arrange: server returning a non-conflict rejection on first key and a 403 upload error on second key.
  const { url: baseUrl } = await startServer(async (req, res) => {
    const body = await readRequestBuffer(req);
    if (req.url.endsWith('/CreateCacheEntry')) {
      const payload = JSON.parse(body.toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (payload.key === 'quota-key') {
        res.end(JSON.stringify({ ok: false, message: 'cache quota exceeded' }));
        return;
      }
      res.end(JSON.stringify({ ok: true, signedUploadUrl: `${baseUrl}/blob/fail?sig=secret-sas-value` }));
      return;
    }
    if (req.method === 'PUT') {
      res.writeHead(403);
      res.end('sas expired');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const dir = createTempDir();
  const filePath = join(dir, 'snap.gz');
  writeFileSync(filePath, 'bytes', 'utf8');
  const env = { ACTIONS_RESULTS_URL: baseUrl, ACTIONS_RUNTIME_TOKEN: 'runtime-token' };

  // Act: attempt save on quota-rejected key and on SAS-rejected upload URL.
  const quotaPromise = saveCacheBlob({ key: 'quota-key', version: 'v1', filePath, env, retryDelayMs: 0 });
  const uploadPromise = saveCacheBlob({ key: 'upload-fail', version: 'v1', filePath, env, retryDelayMs: 0 });

  // Assert: quota error surfaces directly and upload error strips the SAS query secret.
  await assert.rejects(quotaPromise, /cache quota exceeded/);
  await assert.rejects(uploadPromise, (error) => {
    assert.match(error.message, /HTTP 403/);
    assert.equal(error.message.includes('secret-sas-value'), false);
    return true;
  });
});

test('runMain_defaultBranchPush_restoresSnapshotStartsWritableReapiCacheAndWritesConfig', async () => {
  // Arrange: fake weld + fake reapi-cache pre-installed under isolated HOME, clean Git repo, mock Cache v2 server.
  const repoDir = initGitRepo();
  writeFileSync(join(repoDir, 'BUILD'), 'repo("demo")\n', 'utf8');
  execFileSync('git', ['-C', repoDir, 'add', 'BUILD'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'Add BUILD'], { stdio: 'ignore' });
  const fakeHome = createTempDir();
  const binDir = join(fakeHome, '.local', 'bin');
  mkdirSync(binDir, { recursive: true });
  const weldLogPath = join(fakeHome, 'weld-args.log');
  const pcArgsPath = join(fakeHome, 'pc-args.json');
  const pcFlushPath = join(fakeHome, 'pc-flush.json');
  writeFakeBinary(
    binDir,
    'weld',
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(${JSON.stringify(weldLogPath)}, process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('restore')) {
  const repoIdx = process.argv.indexOf('--repo');
  const repo = process.argv[repoIdx + 1];
  mkdirSync(join(repo, 'weld-out'), { recursive: true });
  writeFileSync(join(repo, 'weld-out', 'graph.db'), 'restored-db');
}
`,
  );
  cacheWeldRelease(binDir);
  writeFakeBinary(
    binDir,
    'reapi-cache',
    `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'serve') {
  writeFileSync(${JSON.stringify(pcArgsPath)}, JSON.stringify(args));
  const port = args[args.indexOf('--port') + 1];
  process.stderr.write('reapi-cache: listening on 127.0.0.1:' + port + '\\n');
  setInterval(() => {}, 1000);
} else if (args[0] === 'flush') {
  writeFileSync(${JSON.stringify(pcFlushPath)}, JSON.stringify(args));
}
`,
  );
  writeFileSync(join(binDir, '.reapi-cache-version'), 'reapi-cache-latest\n', 'utf8');
  const { url: baseUrl } = await startServer(async (req, res) => {
    await readRequestBuffer(req);
    if (req.url.endsWith('/GetCacheEntryDownloadURL')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          matchedKey: 'demo-Linux-X64-CI-0123456789abcdef0123456789abcdef01234567',
          signedDownloadUrl: `${baseUrl}/blob/snap?sig=secret`,
        }),
      );
      return;
    }
    if (req.url.startsWith('/blob/snap')) {
      res.writeHead(200);
      res.end('fake-gzip-snapshot');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const stateFile = join(fakeHome, 'github-state.txt');
  const pathFile = join(fakeHome, 'github-path.txt');
  const env = {
    HOME: fakeHome,
    PATH: process.env.PATH,
    GITHUB_WORKSPACE: repoDir,
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW: 'CI',
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    GITHUB_STATE: stateFile,
    GITHUB_PATH: pathFile,
    ACTIONS_RESULTS_URL: baseUrl,
    ACTIONS_RUNTIME_TOKEN: 'runtime-token',
    'INPUT_CACHE-KEY-PREFIX': 'demo',
    'INPUT_ENABLE-REAPI': 'true',
  };

  // Act: run main action, then run post step using the persisted GITHUB_STATE entries.
  await runMain(env);
  const stateMap = parseStateFile(stateFile);
  const pcPid = Number(stateMap.WELD_REAPI_CACHE_PID);
  spawnedPids.push(pcPid);
  const pcArgs = JSON.parse(readFileSync(pcArgsPath, 'utf8'));
  const localConfig = readFileSync(join(repoDir, '.weld.local'), 'utf8');
  const postEnv = {
    ...env,
    POST_JOB_STATUS: 'failure',
    ...Object.fromEntries(Object.entries(stateMap).map(([key, value]) => [`STATE_${key}`, value])),
  };
  await runPost(postEnv);

  // Assert: restore used --repo, reapi-cache received all required flags + --writable, and post flushed with --port.
  const weldLog = readFileSync(weldLogPath, 'utf8');
  assert.match(weldLog, /--version/);
  assert.match(weldLog, new RegExp(`--repo ${escapeRegex(repoDir)} state restore `));
  assert.equal(pcArgs[0], 'serve');
  assert.equal(pcArgs[pcArgs.indexOf('--port') + 1], stateMap.WELD_REAPI_CACHE_PORT);
  assert.ok(Number(stateMap.WELD_REAPI_CACHE_PORT) > 0);
  assert.equal(pcArgs[pcArgs.indexOf('--work-dir') + 1], join(repoDir, '.weld-ci', 'reapi-cache-work'));
  assert.ok(pcArgs.includes('--store=gha'));
  assert.equal(pcArgs[pcArgs.indexOf('--key-prefix') + 1], 'demo-CI-reapi');
  assert.equal(pcArgs[pcArgs.indexOf('--version-salt') + 1], 'Linux-X64');
  assert.equal(pcArgs[pcArgs.indexOf('--pack-validation') + 1], 'lazy');
  assert.ok(pcArgs.includes('--writable'));
  assert.equal(
    localConfig,
    `cache(endpoint: "grpc://127.0.0.1:${stateMap.WELD_REAPI_CACHE_PORT}", upload: true, tls: false)\n`,
  );
  assert.deepEqual(JSON.parse(readFileSync(pcFlushPath, 'utf8')), ['flush', '--port', stateMap.WELD_REAPI_CACHE_PORT]);
  assert.equal(isProcessAlive(pcPid), false);
});

test('runMain_pullRequestEvent_startsReadOnlyReapiCacheWithoutWritableFlag', async () => {
  // Arrange: pre-installed fake binaries and a pull_request event environment.
  const repoDir = initGitRepo();
  writeFileSync(join(repoDir, 'BUILD'), 'repo("demo")\n', 'utf8');
  const fakeHome = createTempDir();
  const binDir = join(fakeHome, '.local', 'bin');
  mkdirSync(binDir, { recursive: true });
  const pcArgsPath = join(fakeHome, 'pc-args.json');
  writeFakeBinary(binDir, 'weld', '');
  cacheWeldRelease(binDir);
  writeFakeBinary(
    binDir,
    'reapi-cache',
    `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'serve') {
  writeFileSync(${JSON.stringify(pcArgsPath)}, JSON.stringify(args));
  const port = args[args.indexOf('--port') + 1];
  process.stderr.write('reapi-cache: listening on 127.0.0.1:' + port + '\\n');
  setInterval(() => {}, 1000);
}
`,
  );
  writeFileSync(join(binDir, '.reapi-cache-version'), 'reapi-cache-latest\n', 'utf8');
  const { url: baseUrl } = await startServer(async (req, res) => {
    await readRequestBuffer(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  const stateFile = join(fakeHome, 'github-state.txt');
  const env = {
    HOME: fakeHome,
    PATH: process.env.PATH,
    GITHUB_WORKSPACE: repoDir,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REF: 'refs/pull/99/merge',
    GITHUB_WORKFLOW: 'Presubmit',
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    GITHUB_STATE: stateFile,
    ACTIONS_RESULTS_URL: baseUrl,
    ACTIONS_RUNTIME_TOKEN: 'runtime-token',
    'INPUT_ENABLE-REAPI': 'true',
  };

  // Act: run main action on a pull request event.
  await runMain(env);
  const stateMap = parseStateFile(stateFile);
  spawnedPids.push(Number(stateMap.WELD_REAPI_CACHE_PID));
  const pcArgs = JSON.parse(readFileSync(pcArgsPath, 'utf8'));
  const localConfig = readFileSync(join(repoDir, '.weld.local'), 'utf8');

  // Assert: reapi-cache omitted --writable, config set upload: false, and state recorded read-only.
  assert.equal(stateMap.WELD_CAN_WRITE, 'false');
  assert.equal(pcArgs.includes('--writable'), false);
  assert.equal(pcArgs[pcArgs.indexOf('--pack-validation') + 1], 'lazy');
  assert.match(localConfig, /upload: false/);
});

test('runMain_eagerPackValidation_passesEagerFlagToReapiCache', async () => {
  // Arrange: pre-installed fake binaries with reapi-pack-validation set to eager.
  const repoDir = initGitRepo();
  writeFileSync(join(repoDir, 'BUILD'), 'repo("demo")\n', 'utf8');
  const fakeHome = createTempDir();
  const binDir = join(fakeHome, '.local', 'bin');
  mkdirSync(binDir, { recursive: true });
  const pcArgsPath = join(fakeHome, 'pc-args.json');
  writeFakeBinary(binDir, 'weld', '');
  cacheWeldRelease(binDir);
  writeFakeBinary(
    binDir,
    'reapi-cache',
    `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'serve') {
  writeFileSync(${JSON.stringify(pcArgsPath)}, JSON.stringify(args));
  const port = args[args.indexOf('--port') + 1];
  process.stderr.write('reapi-cache: listening on 127.0.0.1:' + port + '\\n');
  setInterval(() => {}, 1000);
}
`,
  );
  writeFileSync(join(binDir, '.reapi-cache-version'), 'reapi-cache-latest\n', 'utf8');
  const { url: baseUrl } = await startServer(async (req, res) => {
    await readRequestBuffer(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false }));
  });
  const stateFile = join(fakeHome, 'github-state.txt');
  const env = {
    HOME: fakeHome,
    PATH: process.env.PATH,
    GITHUB_WORKSPACE: repoDir,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REF: 'refs/pull/99/merge',
    GITHUB_WORKFLOW: 'Presubmit',
    RUNNER_OS: 'Linux',
    RUNNER_ARCH: 'X64',
    GITHUB_STATE: stateFile,
    ACTIONS_RESULTS_URL: baseUrl,
    ACTIONS_RUNTIME_TOKEN: 'runtime-token',
    'INPUT_ENABLE-REAPI': 'true',
    'INPUT_REAPI-PACK-VALIDATION': 'eager',
  };

  // Act: run main action with eager pack validation enabled.
  await runMain(env);
  const stateMap = parseStateFile(stateFile);
  spawnedPids.push(Number(stateMap.WELD_REAPI_CACHE_PID));
  const pcArgs = JSON.parse(readFileSync(pcArgsPath, 'utf8'));

  // Assert: reapi-cache received --pack-validation eager.
  assert.equal(pcArgs[pcArgs.indexOf('--pack-validation') + 1], 'eager');
});

test('runMain_windowsAutoReapiMode_restoresSnapshotAndSkipsMissingReapiCache', async () => {
  // Arrange: simulate win32/x64 host with weld.exe installed, mock Cache v2 server, and auto REAPI mode.
  const repoDir = initGitRepo();
  writeFileSync(join(repoDir, 'BUILD'), 'repo("demo")\n', 'utf8');
  const fakeHome = createTempDir();
  const binDir = join(fakeHome, '.local', 'bin');
  mkdirSync(binDir, { recursive: true });
  const weldLogPath = join(fakeHome, 'weld-args.log');
  writeFakeBinary(
    binDir,
    'weld.exe',
    `import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(${JSON.stringify(weldLogPath)}, process.argv.slice(2).join(' ') + '\\n');
if (process.argv.includes('restore')) {
  const repoIdx = process.argv.indexOf('--repo');
  const repo = process.argv[repoIdx + 1];
  mkdirSync(join(repo, 'weld-out'), { recursive: true });
  writeFileSync(join(repo, 'weld-out', 'graph.db'), 'restored-db');
}
`,
  );
  cacheWeldRelease(binDir, 'win32', 'x64');
  const { url: baseUrl } = await startServer(async (req, res) => {
    await readRequestBuffer(req);
    if (req.url.endsWith('/GetCacheEntryDownloadURL')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          matchedKey: 'demo-Windows-X64-CI-0123456789abcdef0123456789abcdef01234567',
          signedDownloadUrl: `${baseUrl}/blob/snap?sig=secret`,
        }),
      );
      return;
    }
    if (req.url.startsWith('/blob/snap')) {
      res.writeHead(200);
      res.end('fake-gzip-snapshot');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const stateFile = join(fakeHome, 'github-state.txt');
  const env = {
    HOME: fakeHome,
    PATH: process.env.PATH,
    GITHUB_WORKSPACE: repoDir,
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_WORKFLOW: 'CI',
    RUNNER_OS: 'Windows',
    RUNNER_ARCH: 'X64',
    GITHUB_STATE: stateFile,
    ACTIONS_RESULTS_URL: baseUrl,
    ACTIONS_RUNTIME_TOKEN: 'runtime-token',
    'INPUT_CACHE-KEY-PREFIX': 'demo',
    'INPUT_ENABLE-REAPI': 'auto',
  };
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const originalArch = Object.getOwnPropertyDescriptor(process, 'arch');
  const originalStdoutWrite = process.stdout.write;
  let capturedStdout = '';
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  Object.defineProperty(process, 'arch', { value: 'x64', configurable: true });
  process.stdout.write = (chunk, encoding, callback) => {
    capturedStdout += String(chunk);
    return originalStdoutWrite.call(process.stdout, chunk, encoding, callback);
  };

  // Act: run main action on simulated win32/x64 host.
  try {
    await runMain(env);
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform);
    Object.defineProperty(process, 'arch', originalArch);
    process.stdout.write = originalStdoutWrite;
  }
  const stateMap = parseStateFile(stateFile);
  const weldLog = readFileSync(weldLogPath, 'utf8');

  // Assert: snapshot restore ran via weld.exe while missing reapi-cache asset was skipped cleanly.
  assert.equal(stateMap.WELD_BIN, join(binDir, 'weld.exe'));
  assert.equal(stateMap.WELD_REAPI_CACHE_PID, undefined);
  assert.equal(existsSync(join(repoDir, '.weld.local')), false);
  assert.match(weldLog, new RegExp(`--repo ${escapeRegex(repoDir)} state restore `));
  assert.match(capturedStdout, /Skipping reapi-cache REAPI cache: Unsupported platform for reapi-cache: win32\/x64\./);
});

test('appendEnv_validEntries_writesGithubEnvFile', () => {
  // Arrange: temporary GITHUB_ENV file.
  const dir = createTempDir();
  const envFile = join(dir, 'github_env');
  writeFileSync(envFile, '', 'utf8');

  // Act: export WELD_NO_DAEMON via appendEnv.
  appendEnv({ WELD_NO_DAEMON: '1', IGNORED_EMPTY: '' }, { GITHUB_ENV: envFile });

  // Assert: non-empty entry is appended in GITHUB_ENV format.
  assert.equal(readFileSync(envFile, 'utf8'), 'WELD_NO_DAEMON=1\n');
});

test('runPost_dirtyCheckout_skipsSnapshotSave', async () => {
  // Arrange: Git repo with uncommitted file, weld-out/graph.db, and fake weld recording invocations.
  const repoDir = initGitRepo();
  const binDir = createTempDir();
  ensureGitExcluded(repoDir, DEFAULT_EXCLUDES);
  writeFileSync(join(repoDir, 'dirty.txt'), 'uncommitted', 'utf8');
  mkdirSync(join(repoDir, 'weld-out'), { recursive: true });
  writeFileSync(graphDbPath(repoDir), 'db', 'utf8');
  const markerPath = join(binDir, 'weld-called.txt');
  const weldBin = writeFakeBinary(
    binDir,
    'fake-weld.mjs',
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(markerPath)}, process.argv.slice(2).join(' '));
`,
  );
  const env = {
    STATE_WELD_BIN: weldBin,
    STATE_WELD_WORKDIR: repoDir,
    STATE_WELD_CAN_WRITE: 'true',
    STATE_WELD_SNAPSHOT_KEY: 'weld-graph-key',
    STATE_WELD_VERSION: 'v0.5.0',
    STATE_WELD_CI_DIR: join(repoDir, '.weld-ci'),
    POST_JOB_STATUS: 'success',
    ACTIONS_RESULTS_URL: 'http://127.0.0.1:1',
    ACTIONS_RUNTIME_TOKEN: 'token',
  };

  // Act: run the post step against the dirty checkout.
  await runPost(env);

  // Assert: snapshot save was never invoked.
  assert.equal(existsSync(markerPath), false);
});

test('runPost_unsetJobStatus_failsClosedAndSkipsSnapshotSave', async () => {
  // Arrange: clean Git repo with graph.db and writable state, but POST_JOB_STATUS omitted.
  const repoDir = initGitRepo();
  const binDir = createTempDir();
  ensureGitExcluded(repoDir, DEFAULT_EXCLUDES);
  mkdirSync(join(repoDir, 'weld-out'), { recursive: true });
  writeFileSync(graphDbPath(repoDir), 'db', 'utf8');
  const markerPath = join(binDir, 'weld-called.txt');
  const weldBin = writeFakeBinary(
    binDir,
    'fake-weld.mjs',
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(markerPath)}, 'called');
`,
  );
  const env = {
    STATE_WELD_BIN: weldBin,
    STATE_WELD_WORKDIR: repoDir,
    STATE_WELD_CAN_WRITE: 'true',
    STATE_WELD_SNAPSHOT_KEY: 'weld-graph-key',
    STATE_WELD_VERSION: 'v0.5.0',
    STATE_WELD_CI_DIR: join(repoDir, '.weld-ci'),
    ACTIONS_RESULTS_URL: 'http://127.0.0.1:1',
    ACTIONS_RUNTIME_TOKEN: 'token',
  };

  // Act: run post step without POST_JOB_STATUS.
  await runPost(env);

  // Assert: snapshot save fails closed and is skipped.
  assert.equal(existsSync(markerPath), false);
});

test('runPost_failedJob_skipsSnapshotSaveAndFlushesReapiCacheWithPort', async () => {
  // Arrange: clean Git repo with graph.db, fake weld, fake reapi-cache, and live child process.
  const repoDir = initGitRepo();
  const binDir = createTempDir();
  ensureGitExcluded(repoDir, DEFAULT_EXCLUDES);
  mkdirSync(join(repoDir, 'weld-out'), { recursive: true });
  writeFileSync(graphDbPath(repoDir), 'db', 'utf8');
  const weldMarker = join(binDir, 'weld-called.txt');
  const flushMarker = join(binDir, 'pc-flushed.txt');
  const weldBin = writeFakeBinary(
    binDir,
    'fake-weld.mjs',
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(weldMarker)}, 'called');
`,
  );
  const pcBin = writeFakeBinary(
    binDir,
    'fake-pc.mjs',
    `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(flushMarker)}, process.argv.slice(2).join(' '));
`,
  );
  const daemon = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  spawnedPids.push(daemon.pid);
  const env = {
    STATE_WELD_BIN: weldBin,
    STATE_WELD_WORKDIR: repoDir,
    STATE_WELD_CAN_WRITE: 'true',
    STATE_WELD_SNAPSHOT_KEY: 'weld-graph-key',
    STATE_WELD_VERSION: 'v0.5.0',
    STATE_WELD_CI_DIR: join(repoDir, '.weld-ci'),
    STATE_WELD_REAPI_CACHE_BIN: pcBin,
    STATE_WELD_REAPI_CACHE_PID: String(daemon.pid),
    STATE_WELD_REAPI_CACHE_PORT: '41234',
    POST_JOB_STATUS: 'failure',
    ACTIONS_RESULTS_URL: 'http://127.0.0.1:1',
    ACTIONS_RUNTIME_TOKEN: 'token',
  };

  // Act: run post step after a failed job.
  await runPost(env);

  // Assert: weld save was skipped, reapi-cache flushed with --port, and daemon exited cleanly.
  assert.equal(existsSync(weldMarker), false);
  assert.equal(readFileSync(flushMarker, 'utf8'), 'flush --port 41234');
  assert.equal(isProcessAlive(daemon.pid), false);
});

test('runPost_cleanSuccessfulJob_savesUploadsAndCleansTempFile', async () => {
  // Arrange: clean Git repo with weld-out/graph.db, fake weld saving snapshot bytes, and mock cache server.
  const repoDir = initGitRepo();
  const binDir = createTempDir();
  ensureGitExcluded(repoDir, DEFAULT_EXCLUDES);
  mkdirSync(join(repoDir, 'weld-out'), { recursive: true });
  writeFileSync(graphDbPath(repoDir), 'db', 'utf8');
  let uploadedBytes = null;
  let finalizedSize = null;
  const { url: baseUrl } = await startServer(async (req, res) => {
    const body = await readRequestBuffer(req);
    if (req.url.endsWith('/CreateCacheEntry')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, signedUploadUrl: `${baseUrl}/upload?sig=s` }));
      return;
    }
    if (req.url.startsWith('/upload')) {
      uploadedBytes = body.toString('utf8');
      res.writeHead(201);
      res.end();
      return;
    }
    if (req.url.endsWith('/FinalizeCacheEntryUpload')) {
      finalizedSize = JSON.parse(body.toString('utf8')).size_bytes;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, entryId: 99 }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const weldBin = writeFakeBinary(
    binDir,
    'fake-weld.mjs',
    `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--repo' && args[2] === 'state' && args[3] === 'save') {
  writeFileSync(args[4], 'saved-graph-bytes');
}
`,
  );
  const ciDir = join(repoDir, '.weld-ci');
  const env = {
    STATE_WELD_BIN: weldBin,
    STATE_WELD_WORKDIR: repoDir,
    STATE_WELD_CAN_WRITE: 'true',
    STATE_WELD_SNAPSHOT_KEY: 'weld-graph-clean-key',
    STATE_WELD_VERSION: 'v0.5.0',
    STATE_WELD_CI_DIR: ciDir,
    POST_JOB_STATUS: 'success',
    ACTIONS_RESULTS_URL: baseUrl,
    ACTIONS_RUNTIME_TOKEN: 'token',
  };

  // Act: run post step on the clean successful checkout.
  await runPost(env);

  // Assert: snapshot uploaded with string size_bytes and temporary file removed.
  assert.equal(uploadedBytes, 'saved-graph-bytes');
  assert.equal(finalizedSize, String('saved-graph-bytes'.length));
  assert.equal(existsSync(join(ciDir, 'save.snapshot')), false);
});

function createTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'setup-ci-weld-test-'));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo() {
  const dir = createTempDir();
  execFileSync('git', ['-C', dir, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  writeFileSync(join(dir, 'README.md'), 'initial\n', 'utf8');
  execFileSync('git', ['-C', dir, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', 'Initial'], { stdio: 'ignore' });
  return dir;
}

function writeFakeBinary(dir, name, source) {
  const filePath = join(dir, name);
  if (name.endsWith('.exe')) {
    const implPath = join(dir, `${name}.mjs`);
    writeFileSync(implPath, source, 'utf8');
    writeFileSync(filePath, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(implPath)} "$@"\n`, 'utf8');
  } else {
    writeFileSync(filePath, `#!${process.execPath}\n${source}`, 'utf8');
  }
  chmodSync(filePath, 0o755);
  return filePath;
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function parseStateFile(filePath) {
  const map = {};
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const index = line.indexOf('=');
    if (index > 0) {
      map[line.slice(0, index)] = line.slice(index + 1);
    }
  }
  return map;
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function startServer(handler) {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((error) => {
      res.writeHead(500);
      res.end(error.message);
    });
  });
  activeServers.push(server);
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address();
  return { server, url: `http://127.0.0.1:${address.port}` };
}

function readRequestBuffer(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', rejectPromise);
  });
}

test('computeCacheVersion_scopesSnapshotByFormatAndRelease', () => {
  const version = computeCacheVersion('v0.5.0');
  assert.equal(version, createHash('sha256').update('weld-blood-graph-v1|v0.5.0').digest('hex'));
  assert.notEqual(version, computeCacheVersion('v0.4.1'));
});

test('releaseChecksum_requiresUniqueExactPlatformMatch', () => {
  const hash = 'a'.repeat(64);
  const line = `${hash}  weld-linux-x86_64`;
  assert.equal(releaseChecksum(`${line}\r\n`, 'weld-linux-x86_64'), hash);
  for (const invalid of [`${line}.exe`, `${line}\n${line}`, 'untrusted  weld-linux-x86_64']) {
    assert.throws(() => releaseChecksum(invalid, 'weld-linux-x86_64'), /Expected one SHA-256/);
  }
});

test('renderLocalConfig_escapesInterpolationInEndpoint', () => {
  const config = renderLocalConfig({ remoteCacheAddress: 'grpc://$host:1234' });
  assert.equal(config, 'cache(endpoint: "grpc://\\$host:1234", upload: false, tls: false)\n');
});

for (const valid of [true, false]) {
  test(`runMain_coldDownload_${valid ? 'installsAndRechecksCachedBinary' : 'rejectsDigestMismatch'}`, async t => {
    const home = createTempDir();
    const env = {
      HOME: home, PATH: process.env.PATH, GITHUB_REPOSITORY: 'org/consumer',
      GITHUB_TOKEN: 'mock-only', 'INPUT_ENABLE-CACHE': 'false',
    };
    const asset = resolvePlatformAsset();
    const base = 'https://github.com/ravi-upadhyay-pi/weld/releases/download/v0.5.0';
    const binary = '#!/bin/sh\necho 0.5.0\n';
    const expected = createHash('sha256').update(binary).digest('hex');
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
      assert.equal(headers.Authorization, undefined);
      requests.push(url);
      if (url === `${base}/SHA256SUMS.txt`) return new Response(`${expected}  ${asset}\n`);
      assert.equal(url, `${base}/${asset}`);
      return new Response(valid ? binary : 'corrupt');
    });
    const path = join(home, '.local', 'bin', resolveBinaryName('weld'));
    if (valid) {
      await runMain(env);
      await runMain(env);
      assert.equal(readFileSync(path, 'utf8'), binary);
    } else {
      await assert.rejects(runMain(env), /SHA-256 mismatch/);
      assert.equal(existsSync(path), false);
    }
    assert.deepEqual(requests, [`${base}/SHA256SUMS.txt`, `${base}/${asset}`]);
  });
}
