import { execFile, execFileSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { hasGhaCacheEnv, restoreCacheBlob } from './gha_cache.mjs';
import {
  DEFAULT_EXCLUDES,
  appendEnv,
  appendPath,
  appendState,
  buildGraphCacheKey,
  computeCacheVersion,
  computeFileSha256,
  delayMs,
  downloadToFile,
  ensureGitExcluded,
  extractSavedCommit,
  getActionInput,
  getGitHead,
  graphDbPath,
  isProcessAlive,
  logError,
  logNotice,
  logWarning,
  parseBoolInput,
  parsePackValidationMode,
  parseReapiMode,
  removeIfPresent,
  renderLocalConfig,
  releaseChecksum,
  resolveBinaryName,
  resolvePlatformAsset,
  resolveReapiCacheAsset,
  sanitizeKeySegment,
  sendSignal,
  shouldSaveCache,
} from './lib.mjs';

const REAPI_CACHE_START_TIMEOUT_MS = 30000;
const LISTENING_PATTERN = /listening on (?:127\.0\.0\.1|\[::1\]):(\d+)/i;
const execFileAsync = promisify(execFile);

/** Installs Weld, restores an optional graph snapshot, and starts reapi-cache REAPI when enabled. */
export async function runMain(env = process.env) {
  const config = readConfig(env);
  const binDir = join(env.HOME || env.USERPROFILE || homedir(), '.local', 'bin');
  const weldPath = await ensureBinaryInstalled({
    binDir,
    binaryName: resolveBinaryName('weld'),
    markerName: '.weld-version',
    repo: config.weldRepo,
    version: config.weldVersion,
    assetName: resolvePlatformAsset(),
    expectedSha256: config.weldSha256,
    verifyRelease: true,
    token: env.GH_TOKEN || env.GITHUB_TOKEN || '',
    allowAnonymousFallback: config.weldRepo !== env.GITHUB_REPOSITORY,
  });
  appendPath(binDir, env);
  if (!env.WELD_NO_DAEMON) {
    appendEnv({ WELD_NO_DAEMON: '1' }, env);
  }
  execFileSync(weldPath, ['--version'], { stdio: 'inherit', env });
  if (!config.enableCache) {
    return;
  }
  if (!existsSync(config.workDir)) {
    throw new Error(`working-directory does not exist: ${config.workDir}`);
  }
  if (!hasRepoMarker(config.workDir)) {
    logWarning(`No BUILD found in '${config.workDir}'; check working-directory if this is unintended.`);
  }
  const canWrite = shouldSaveCache(config.saveMode, env);
  const ciDir = join(config.workDir, '.weld-ci');
  const os = env.RUNNER_OS || process.platform;
  const arch = env.RUNNER_ARCH || process.arch;
  const workflow = env.GITHUB_WORKFLOW || 'ci';
  const { key: snapshotKey, restorePrefix } = buildGraphCacheKey({
    prefix: config.cacheKeyPrefix,
    os,
    arch,
    workflow,
    sha: getGitHead(config.workDir) || env.GITHUB_SHA || 'unknown',
  });
  ensureGitExcluded(config.workDir, DEFAULT_EXCLUDES);
  appendState(
    {
      WELD_BIN: weldPath,
      WELD_WORKDIR: config.workDir,
      WELD_CAN_WRITE: canWrite ? 'true' : 'false',
      WELD_SNAPSHOT_KEY: snapshotKey,
      WELD_VERSION: config.weldVersion,
      WELD_CI_DIR: ciDir,
    },
    env,
  );
  const tasks = [
    tryRestoreGraphSnapshot({
      weldPath,
      workDir: config.workDir,
      ciDir,
      snapshotKey,
      restorePrefix,
      weldVersion: config.weldVersion,
      env,
    }),
  ];
  if (config.enableReapi !== 'false') {
    tasks.push(trySetupReapi({ config, binDir, ciDir, canWrite, os, arch, workflow, env }));
  }
  await Promise.all(tasks);
}

function readConfig(env) {
  const workingDirectory = getActionInput('working-directory', '.', env);
  return {
    weldVersion: getActionInput('weld-version', 'v0.3.0', env),
    weldRepo: getActionInput('weld-repo', 'ravi-upadhyay-pi/weld', env),
    weldSha256: getActionInput('weld-sha256', '', env),
    reapiCacheVersion: getActionInput('reapi-cache-version', 'reapi-cache-latest', env),
    reapiCacheRepo: getActionInput('reapi-cache-repo', 'ravi-upadhyay-pi/reapi-cache', env),
    enableCache: parseBoolInput('enable-cache', getActionInput('enable-cache', 'true', env)),
    enableReapi: parseReapiMode(getActionInput('enable-reapi', 'auto', env)),
    reapiPackValidation: parsePackValidationMode(getActionInput('reapi-pack-validation', 'lazy', env)),
    saveMode: getActionInput('save-cache', 'default-branch', env),
    cacheKeyPrefix: getActionInput('cache-key-prefix', 'weld-graph', env),
    workDir: resolve(env.GITHUB_WORKSPACE || process.cwd(), workingDirectory),
  };
}

function hasRepoMarker(workDir) {
  return existsSync(join(workDir, 'BUILD'));
}

async function ensureBinaryInstalled({
  binDir,
  binaryName,
  markerName,
  repo,
  version,
  assetName,
  expectedSha256,
  verifyRelease = false,
  token,
  allowAnonymousFallback = false,
}) {
  const destPath = join(binDir, binaryName);
  const markerPath = join(binDir, markerName);
  const base = `https://github.com/${repo}/releases/download/${version}`;
  if (verifyRelease && !expectedSha256.trim()) {
    const manifest = `${markerPath}.sha256`;
    const identity = `${repo}@${version}`;
    if (!existsSync(manifest) || !existsSync(markerPath) || readFileSync(markerPath, 'utf8').trim() !== identity) {
      await downloadToFile(`${base}/SHA256SUMS.txt`, manifest, {
        executable: false,
        token: allowAnonymousFallback ? '' : token,
      });
    }
    expectedSha256 = releaseChecksum(readFileSync(manifest, 'utf8'), assetName);
    version = identity;
  }
  if (isInstalledBinaryValid(destPath, markerPath, version, expectedSha256)) {
    return destPath;
  }
  const url = `${base}/${assetName}`;
  const downloadOptions = {
    expectedSha256,
    executable: true,
    gunzip: assetName.endsWith('.gz'),
  };
  mkdirSync(binDir, { recursive: true });
  try {
    await downloadToFile(url, destPath, { ...downloadOptions, token });
  } catch (error) {
    // A repo-scoped GITHUB_TOKEN returns 401/403/404 when fetching releases from another public repo.
    if (!token || !allowAnonymousFallback || ![401, 403, 404].includes(error.statusCode)) {
      throw error;
    }
    await downloadToFile(url, destPath, { ...downloadOptions, token: '' });
  }
  writeFileSync(markerPath, `${version}\n`, 'utf8');
  return destPath;
}

function isInstalledBinaryValid(destPath, markerPath, version, expectedSha256) {
  if (!existsSync(destPath) || !existsSync(markerPath)) {
    return false;
  }
  if (readFileSync(markerPath, 'utf8').trim() !== version) {
    return false;
  }
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  return !normalizedExpected || computeFileSha256(destPath) === normalizedExpected;
}

async function tryRestoreGraphSnapshot({ weldPath, workDir, ciDir, snapshotKey, restorePrefix, weldVersion, env }) {
  if (!hasGhaCacheEnv(env)) {
    logNotice('ACTIONS_RESULTS_URL or ACTIONS_RUNTIME_TOKEN not set; skipping Weld graph snapshot restore.');
    return;
  }
  if (existsSync(graphDbPath(workDir))) {
    logNotice('Existing weld-out/graph.db found; keeping local Weld graph.');
    return;
  }
  mkdirSync(ciDir, { recursive: true });
  const tempPath = join(ciDir, 'restore.snapshot');
  try {
    const restored = await restoreCacheBlob({
      key: snapshotKey,
      restoreKeys: [restorePrefix],
      version: computeCacheVersion(weldVersion),
      destPath: tempPath,
      env,
    });
    if (!restored) {
      logNotice('No Weld graph snapshot found; starting cold.');
      return;
    }
    await execFileAsync(weldPath, ['--repo', workDir, 'state', 'restore', tempPath], {
      cwd: workDir,
      env,
    });
    logNotice(`Restored Weld graph snapshot from key '${restored.matchedKey}'.`);
    const savedHead = extractSavedCommit(restored.matchedKey, restorePrefix);
    if (savedHead) {
      tryFetchBaselineCommit(workDir, savedHead, env);
    }
  } catch (error) {
    logNotice(`Ignoring unavailable or incompatible Weld snapshot (${error.message}); continuing cold.`);
  } finally {
    removeIfPresent(tempPath);
  }
}

function tryFetchBaselineCommit(workDir, savedHead, env) {
  const currentHead = getGitHead(workDir);
  if (!currentHead || currentHead === savedHead) {
    return;
  }
  try {
    execFileSync('git', ['-C', workDir, 'cat-file', '-e', `${savedHead}^{commit}`], { stdio: 'ignore' });
    return;
  } catch {
    // Missing locally; fetch the shallow delta commit below.
  }
  try {
    execFileSync('git', ['-C', workDir, 'fetch', '--filter=blob:none', '--depth=1', 'origin', savedHead], {
      stdio: 'ignore',
      env: { ...env, GIT_TERMINAL_PROMPT: '0' },
    });
  } catch (error) {
    logNotice(`Could not fetch baseline commit ${savedHead} (${error.message}); Weld will recheck inputs.`);
  }
}

async function trySetupReapi({ config, binDir, ciDir, canWrite, os, arch, workflow, env }) {
  const required = config.enableReapi === 'true';
  if (!hasGhaCacheEnv(env)) {
    handleReapiUnavailable(required, 'ACTIONS_RESULTS_URL or ACTIONS_RUNTIME_TOKEN is not set');
    return;
  }
  let assetName;
  try {
    assetName = resolveReapiCacheAsset();
  } catch (error) {
    handleReapiUnavailable(required, error.message);
    return;
  }
  let reapiCachePath;
  try {
    reapiCachePath = await ensureBinaryInstalled({
      binDir,
      binaryName: resolveBinaryName('reapi-cache'),
      markerName: '.reapi-cache-version',
      repo: config.reapiCacheRepo,
      version: config.reapiCacheVersion,
      assetName,
      expectedSha256: '',
      token: '',
    });
  } catch (error) {
    handleReapiUnavailable(required, `failed to download reapi-cache (${error.message})`);
    return;
  }
  let started;
  try {
    const keyPrefix = `${sanitizeKeySegment(config.cacheKeyPrefix)}-${sanitizeKeySegment(workflow)}-reapi`;
    const versionSalt = `${sanitizeKeySegment(os)}-${sanitizeKeySegment(arch)}`;
    started = await startReapiCache({
      reapiCachePath,
      ciDir,
      canWrite,
      keyPrefix,
      versionSalt,
      packValidation: config.reapiPackValidation,
      env,
    });
    writeFileSync(
      join(config.workDir, '.weld.local'),
      renderLocalConfig({ remoteCacheAddress: `grpc://127.0.0.1:${started.port}`, upload: canWrite }),
      'utf8',
    );
    appendState(
      {
        WELD_REAPI_CACHE_BIN: reapiCachePath,
        WELD_REAPI_CACHE_PID: String(started.pid),
        WELD_REAPI_CACHE_PORT: String(started.port),
      },
      env,
    );
    logNotice(`Started reapi-cache REAPI v2 cache on 127.0.0.1:${started.port} (writable=${canWrite}).`);
  } catch (error) {
    if (started?.pid) {
      sendSignal(started.pid, 'SIGTERM');
    }
    handleReapiUnavailable(required, `reapi-cache failed to start (${error.message})`);
  }
}

function handleReapiUnavailable(required, reason) {
  if (required) {
    throw new Error(`enable-reapi is 'true' but ${reason}`);
  }
  logNotice(`Skipping reapi-cache REAPI cache: ${reason}.`);
}

async function startReapiCache({
  reapiCachePath,
  ciDir,
  canWrite,
  keyPrefix,
  versionSalt,
  packValidation,
  env,
}) {
  mkdirSync(ciDir, { recursive: true });
  const cacheWorkDir = join(ciDir, 'reapi-cache-work');
  mkdirSync(cacheWorkDir, { recursive: true });
  const requestedPort = await allocateLoopbackPort();
  const logPath = join(ciDir, 'reapi-cache.log');
  writeFileSync(logPath, '', 'utf8');
  const logFd = openSync(logPath, 'a');
  const args = [
    'serve',
    '--port',
    String(requestedPort),
    '--work-dir',
    cacheWorkDir,
    '--store=gha',
    '--key-prefix',
    keyPrefix,
    '--version-salt',
    versionSalt,
    '--pack-validation',
    packValidation,
    ...(canWrite ? ['--writable'] : []),
  ];
  const child = spawn(reapiCachePath, args, { detached: true, stdio: ['ignore', logFd, logFd], env });
  closeSync(logFd);
  child.unref();
  const port = await waitForListeningPort(child.pid, logPath, REAPI_CACHE_START_TIMEOUT_MS);
  return { pid: child.pid, port };
}

function allocateLoopbackPort() {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.unref();
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close((closeError) => {
        if (closeError) {
          rejectPromise(closeError);
          return;
        }
        resolvePromise(address.port);
      });
    });
  });
}

async function waitForListeningPort(pid, logPath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const match = LISTENING_PATTERN.exec(readFileSync(logPath, 'utf8'));
    if (match) {
      const port = Number(match[1]);
      if (port > 0 && port <= 65535) {
        return port;
      }
      sendSignal(pid, 'SIGTERM');
      throw new Error(`reported invalid listening port ${port}`);
    }
    if (!isProcessAlive(pid)) {
      throw new Error(`exited early; log: ${readFileSync(logPath, 'utf8').trim()}`);
    }
    await delayMs(50);
  }
  sendSignal(pid, 'SIGTERM');
  throw new Error(`timed out waiting for listening port; log: ${readFileSync(logPath, 'utf8').trim()}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runMain().catch((error) => {
    logError(error.message);
    process.exitCode = 1;
  });
}
