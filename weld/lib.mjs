import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

export const DEFAULT_EXCLUDES = ['.weld.local', 'weld-out', '.weld-ci'];

const WELD_ASSETS = new Map([
  ['linux:x64', 'weld-linux-x86_64'],
  ['linux:arm64', 'weld-linux-aarch64'],
  ['darwin:arm64', 'weld-macos-aarch64'],
  ['win32:x64', 'weld-windows-x86_64.exe'],
]);

const REAPI_CACHE_ASSETS = new Map([
  ['linux:x64', 'reapi-cache-linux-x64.gz'],
  ['linux:arm64', 'reapi-cache-linux-arm64.gz'],
  ['darwin:arm64', 'reapi-cache-darwin-arm64.gz'],
]);

const VALID_SAVE_MODES = new Set(['default-branch', 'always', 'never']);
const VALID_REAPI_MODES = new Set(['auto', 'true', 'false']);
const VALID_PACK_VALIDATION_MODES = new Set(['lazy', 'eager']);
const TRUSTED_DEFAULT_BRANCH_EVENTS = new Set(['push', 'schedule', 'workflow_dispatch']);
const NEVER_WRITABLE_EVENTS = new Set(['pull_request_target', 'merge_group']);
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

/** Resolves the Weld release asset name for the given Node platform and architecture. */
export function resolvePlatformAsset(platform = process.platform, arch = process.arch) {
  const asset = WELD_ASSETS.get(`${platform}:${arch}`);
  if (!asset) {
    throw new Error(`Unsupported platform for Weld: ${platform}/${arch}`);
  }
  return asset;
}

/** Resolves the executable filename for the given Node platform. */
export function resolveBinaryName(baseName, platform = process.platform) {
  return platform === 'win32' ? `${baseName}.exe` : baseName;
}

/** Resolves the gzipped reapi-cache release asset name for the given Node platform and architecture. */
export function resolveReapiCacheAsset(platform = process.platform, arch = process.arch) {
  const asset = REAPI_CACHE_ASSETS.get(`${platform}:${arch}`);
  if (!asset) {
    throw new Error(`Unsupported platform for reapi-cache: ${platform}/${arch}`);
  }
  return asset;
}

/** Evaluates whether the current CI run is permitted to write shared caches. */
export function shouldSaveCache(saveMode, env = process.env) {
  if (!VALID_SAVE_MODES.has(saveMode)) {
    throw new Error(`save-cache must be 'default-branch', 'always', or 'never' (got '${saveMode}')`);
  }
  if (saveMode === 'never') {
    return false;
  }
  const eventName = env.GITHUB_EVENT_NAME || '';
  if (NEVER_WRITABLE_EVENTS.has(eventName)) {
    return false;
  }
  const payload = readEventPayload(env);
  if (payload.present && !payload.valid) {
    return false;
  }
  if (isForkPullRequest(payload.event)) {
    return false;
  }
  if (saveMode === 'always') {
    return true;
  }
  if (!TRUSTED_DEFAULT_BRANCH_EVENTS.has(eventName) || env.GITHUB_HEAD_REF) {
    return false;
  }
  const defaultBranch = payload.present ? payload.event?.repository?.default_branch || '' : 'main';
  return Boolean(defaultBranch) && env.GITHUB_REF === `refs/heads/${defaultBranch}`;
}

/** Validates and returns the REAPI mode input. */
export function parseReapiMode(rawMode) {
  if (!VALID_REAPI_MODES.has(rawMode)) {
    throw new Error(`enable-reapi must be 'auto', 'true', or 'false' (got '${rawMode}')`);
  }
  return rawMode;
}

/** Validates and normalizes the reapi-cache remote pack validation mode input. */
export function parsePackValidationMode(rawMode) {
  const normalized = String(rawMode ?? '').trim().toLowerCase();
  if (!VALID_PACK_VALIDATION_MODES.has(normalized)) {
    throw new Error(`reapi-pack-validation must be 'lazy' or 'eager' (got '${rawMode}')`);
  }
  return normalized;
}

/** Parses a strict boolean action input string. */
export function parseBoolInput(name, rawValue) {
  if (rawValue === 'true') {
    return true;
  }
  if (rawValue === 'false') {
    return false;
  }
  throw new Error(`${name} must be 'true' or 'false' (got '${rawValue}')`);
}

/** Reads an action input from GitHub Actions environment variables with a fallback default. */
export function getActionInput(name, defaultValue = '', env = process.env) {
  const envKey = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const value = env[envKey];
  return value === undefined || value === '' ? defaultValue : value;
}

/** Renders the runner-local `.weld.local` remote cache configuration. */
export function renderLocalConfig({ remoteCacheAddress, upload = false }) {
  const tls = remoteCacheAddress.startsWith('https://') || remoteCacheAddress.startsWith('grpcs://');
  return `cache(endpoint: "${escapeWeldlangString(remoteCacheAddress)}", upload: ${upload}, tls: ${tls})\n`;
}

/** Returns the canonical path to Weld's persistent graph database inside `workDir`. */
export function graphDbPath(workDir) {
  return join(workDir, 'weld-out', 'graph.db');
}

/** Idempotently appends CI-owned paths to the repository's local `.git/info/exclude` file. */
export function ensureGitExcluded(workDir, entries = DEFAULT_EXCLUDES) {
  const excludePath = resolveGitExcludePath(workDir);
  if (!excludePath) {
    return false;
  }
  mkdirSync(dirname(excludePath), { recursive: true });
  const existingContent = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  const existingLines = new Set(existingContent.split(/\r?\n/));
  const missing = entries.filter((entry) => !existingLines.has(entry));
  if (missing.length === 0) {
    return true;
  }
  const separator = existingContent.length > 0 && !existingContent.endsWith('\n') ? '\n' : '';
  writeFileSync(excludePath, `${existingContent}${separator}${missing.join('\n')}\n`, 'utf8');
  return true;
}

/** Returns true when the Git working tree has no tracked or untracked changes. */
export function isGitWorktreeClean(workDir) {
  try {
    const status = execFileSync('git', ['-C', workDir, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return status.trim() === '';
  } catch {
    return false;
  }
}

/** Returns the current Git HEAD commit SHA or null if unavailable. */
export function getGitHead(workDir) {
  try {
    const sha = execFileSync('git', ['-C', workDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return COMMIT_SHA_PATTERN.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** Builds the primary cache key and restore prefix for a Weld graph snapshot. */
export function buildGraphCacheKey({ prefix, os, arch, workflow, sha }) {
  const restorePrefix = buildGraphRestorePrefix({ prefix, os, arch, workflow });
  return {
    key: `${restorePrefix}${sanitizeKeySegment(sha || 'unknown')}`,
    restorePrefix,
  };
}

/** Builds the prefix used to restore the latest compatible Weld graph snapshot. */
export function buildGraphRestorePrefix({ prefix, os, arch, workflow }) {
  return `${sanitizeKeySegment(prefix)}-${sanitizeKeySegment(os)}-${sanitizeKeySegment(arch)}-${sanitizeKeySegment(workflow)}-`;
}

/** Extracts a 40-character commit SHA suffix from a matched snapshot cache key, if present. */
export function extractSavedCommit(matchedKey, restorePrefix) {
  if (!matchedKey || !restorePrefix || !matchedKey.startsWith(restorePrefix)) {
    return null;
  }
  const suffix = matchedKey.slice(restorePrefix.length);
  return COMMIT_SHA_PATTERN.test(suffix) ? suffix : null;
}

/** Sanitizes a cache key segment so it is safe for GitHub Actions cache keys and prefixes. */
export function sanitizeKeySegment(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
}

/** Computes the deterministic cache API version digest for a Weld release tag. */
export function computeCacheVersion(weldVersion) {
  return createHash('sha256').update(`weld-blood-graph-v1|${weldVersion}`).digest('hex');
}

/** Computes the lowercase SHA-256 hex digest of a local file. */
export function computeFileSha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** Strips query parameters and fragments from URLs so signed SAS tokens never leak into logs. */
export function stripUrlQuery(text) {
  return String(text).replace(/[?#][^\s'"`<>)}\]]*/g, '');
}

/** Select exactly one release checksum. Do not accept substring matches or duplicates. */
export function releaseChecksum(manifest, asset) {
  const hashes = manifest.split(/\r?\n/)
    .map(line => /^([0-9a-f]{64}) [ *](.+)$/i.exec(line))
    .filter(match => match?.[2] === asset);
  if (hashes.length !== 1) throw new Error(`Expected one SHA-256 checksum for ${asset}`);
  return hashes[0][1].toLowerCase();
}

/** Streams a URL to disk with retries, optional gzip decompression, SHA-256 check, atomic rename, and mode 0755 on POSIX. */
export async function downloadToFile(url, destPath, options = {}) {
  const {
    token = '',
    expectedSha256 = '',
    executable = true,
    gunzip = false,
    maxAttempts = 3,
    retryDelayMs = 250,
  } = options;
  const normalizedExpected = expectedSha256.trim().toLowerCase();
  mkdirSync(dirname(destPath), { recursive: true });
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await downloadAttempt({ url, destPath, token, normalizedExpected, executable, gunzip, attempt });
      return destPath;
    } catch (error) {
      lastError = error;
      if (error.nonRetryable || attempt === maxAttempts) {
        throw error;
      }
      await delayMs(retryDelayMs * attempt);
    }
  }
  throw lastError;
}

/** Persists key-value pairs to `GITHUB_STATE` for the action post step. */
export function appendState(values, env = process.env) {
  const stateFile = env.GITHUB_STATE;
  if (!stateFile) {
    return;
  }
  const lines = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => formatEnvEntry(key, String(value)));
  if (lines.length === 0) {
    return;
  }
  appendFileSync(stateFile, lines.join(''), 'utf8');
}

/** Appends a directory to `GITHUB_PATH` for subsequent workflow steps. */
export function appendPath(directory, env = process.env) {
  const pathFile = env.GITHUB_PATH;
  if (!pathFile) {
    return;
  }
  appendFileSync(pathFile, `${directory}\n`, 'utf8');
}

/** Exports environment variables to `GITHUB_ENV` for subsequent workflow steps. */
export function appendEnv(values, env = process.env) {
  const envFile = env.GITHUB_ENV;
  if (!envFile) {
    return;
  }
  const lines = Object.entries(values)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value]) => formatEnvEntry(key, String(value)));
  if (lines.length === 0) {
    return;
  }
  appendFileSync(envFile, lines.join(''), 'utf8');
}

/** Emits a GitHub Actions notice log command. */
export function logNotice(message) {
  process.stdout.write(`::notice::${escapeWorkflowCommand(message)}\n`);
}

/** Emits a GitHub Actions warning log command. */
export function logWarning(message) {
  process.stdout.write(`::warning::${escapeWorkflowCommand(message)}\n`);
}

/** Emits a GitHub Actions error log command. */
export function logError(message) {
  process.stderr.write(`::error::${escapeWorkflowCommand(message)}\n`);
}

/** Sends a signal to `pid`, ignoring errors if the process has already exited. */
export function sendSignal(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    // Already exited.
  }
}

/** Returns true when a process with the given PID is currently running. */
export function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Removes a file if it currently exists on disk. */
export function removeIfPresent(filePath) {
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}

/** Resolves after `ms` milliseconds (immediately when `ms <= 0`). */
export function delayMs(ms) {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function downloadAttempt({ url, destPath, token, normalizedExpected, executable, gunzip, attempt }) {
  const safeUrl = stripUrlQuery(url);
  const tempPath = join(dirname(destPath), `.download-${process.pid}-${Date.now()}-${attempt}.tmp`);
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  try {
    const response = await fetch(url, { redirect: 'follow', headers });
    if (!response.ok) {
      const error = new Error(`Download failed for ${safeUrl}: HTTP ${response.status}`);
      error.statusCode = response.status;
      error.nonRetryable = !isRetryableStatus(response.status);
      throw error;
    }
    if (!response.body) {
      throw new Error(`Download returned empty body for ${safeUrl}`);
    }
    const hasher = createHash('sha256');
    const hashStream = new Transform({
      transform(chunk, _encoding, callback) {
        hasher.update(chunk);
        callback(null, chunk);
      },
    });
    const stages = gunzip
      ? [Readable.fromWeb(response.body), hashStream, createGunzip(), createWriteStream(tempPath)]
      : [Readable.fromWeb(response.body), hashStream, createWriteStream(tempPath)];
    await pipeline(...stages);
    const actualSha256 = hasher.digest('hex');
    if (normalizedExpected && actualSha256 !== normalizedExpected) {
      const error = new Error(`SHA-256 mismatch for ${safeUrl}: expected ${normalizedExpected}, got ${actualSha256}`);
      error.nonRetryable = true;
      throw error;
    }
    if (executable && process.platform !== 'win32') {
      chmodSync(tempPath, 0o755);
    }
    renameSync(tempPath, destPath);
  } catch (error) {
    removeIfPresent(tempPath);
    if (error instanceof Error) {
      error.message = stripUrlQuery(error.message);
    }
    throw error;
  }
}

function readEventPayload(env) {
  const eventPath = env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    return { present: false, valid: true, event: null };
  }
  if (!existsSync(eventPath)) {
    return { present: true, valid: false, event: null };
  }
  try {
    return { present: true, valid: true, event: JSON.parse(readFileSync(eventPath, 'utf8')) };
  } catch {
    return { present: true, valid: false, event: null };
  }
}

function isForkPullRequest(event) {
  const pullRequest = event?.pull_request;
  if (!pullRequest) {
    return false;
  }
  const headRepo = pullRequest.head?.repo;
  const baseRepo = pullRequest.base?.repo || event?.repository;
  if (!headRepo || !baseRepo) {
    return true;
  }
  if (headRepo.id !== undefined && baseRepo.id !== undefined) {
    return headRepo.id !== baseRepo.id;
  }
  return headRepo.full_name !== baseRepo.full_name;
}

function resolveGitExcludePath(workDir) {
  try {
    const rawPath = execFileSync('git', ['-C', workDir, 'rev-parse', '--git-path', 'info/exclude'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return rawPath ? resolve(workDir, rawPath) : null;
  } catch {
    return null;
  }
}

function escapeWeldlangString(value) {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\$/g, () => '\\$')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function escapeWorkflowCommand(value) {
  return String(value).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function formatEnvEntry(key, value) {
  const delimiter = `WELD_EOF_${createHash('sha256').update(`${key}:${value}`).digest('hex').slice(0, 12)}`;
  return value.includes('\n') || value.includes('\r')
    ? `${key}<<${delimiter}\n${value}\n${delimiter}\n`
    : `${key}=${value}\n`;
}

function isRetryableStatus(statusCode) {
  return statusCode === 429 || statusCode >= 500;
}
