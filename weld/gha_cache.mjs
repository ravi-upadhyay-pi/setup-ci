import { createReadStream, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import { delayMs, downloadToFile, stripUrlQuery } from './lib.mjs';

const TWIRP_SERVICE_PATH = '/twirp/github.actions.results.api.v1.CacheService';
const DEFAULT_SINGLE_REQUEST_LIMIT_BYTES = 32 * 1024 * 1024;
const DEFAULT_BLOCK_SIZE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_RETRY_DELAY_MS = 250;
const RATE_LIMIT_RETRY_DELAY_MS = 1000;
const MAX_RETRY_AFTER_SECONDS = 60;

/** Returns true when GitHub Actions Cache v2 environment credentials are present. */
export function hasGhaCacheEnv(env = process.env) {
  return Boolean(env.ACTIONS_RESULTS_URL && env.ACTIONS_RUNTIME_TOKEN);
}

/** Restores the newest matching cache entry from GitHub Actions Cache v2 to `destPath`. */
export async function restoreCacheBlob({
  key,
  restoreKeys = [],
  version,
  destPath,
  env = process.env,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
}) {
  if (!hasGhaCacheEnv(env)) {
    return null;
  }
  const response = await twirpPost('GetCacheEntryDownloadURL', { key, restore_keys: restoreKeys, version }, env, {
    allowNotFound: true,
    retryDelayMs,
  });
  const signedDownloadUrl = response?.signed_download_url || response?.signedDownloadUrl || '';
  if (!response?.ok || !signedDownloadUrl) {
    return null;
  }
  await downloadToFile(signedDownloadUrl, destPath, { executable: false, retryDelayMs });
  return { matchedKey: response.matched_key || response.matchedKey || key };
}

/** Uploads a local file to GitHub Actions Cache v2 under `key` and commits the entry. */
export async function saveCacheBlob({
  key,
  version,
  filePath,
  env = process.env,
  singleRequestLimitBytes = DEFAULT_SINGLE_REQUEST_LIMIT_BYTES,
  blockSizeBytes = DEFAULT_BLOCK_SIZE_BYTES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
}) {
  if (!hasGhaCacheEnv(env)) {
    return { saved: false, reason: 'missing-env' };
  }
  const created = await twirpPost('CreateCacheEntry', { key, version }, env, {
    allowConflict: true,
    retryDelayMs,
  });
  if (created.conflict) {
    return { saved: false, reason: 'already-exists' };
  }
  const signedUploadUrl = created?.signed_upload_url || created?.signedUploadUrl || '';
  if (!created?.ok || !signedUploadUrl) {
    const detail = created?.message ? `: ${stripUrlQuery(created.message)}` : '';
    throw new Error(`CreateCacheEntry failed for key '${key}'${detail}`);
  }
  const sizeBytes = statSync(filePath).size;
  await uploadFileToSignedUrl({
    uploadUrl: signedUploadUrl,
    filePath,
    sizeBytes,
    singleRequestLimitBytes,
    blockSizeBytes,
    retryDelayMs,
  });
  const finalized = await twirpPost(
    'FinalizeCacheEntryUpload',
    { key, size_bytes: String(sizeBytes), version },
    env,
    { retryDelayMs },
  );
  if (!finalized?.ok) {
    const detail = finalized?.message ? `: ${stripUrlQuery(finalized.message)}` : '';
    throw new Error(`FinalizeCacheEntryUpload failed for key '${key}'${detail}`);
  }
  return { saved: true, entryId: finalized.entry_id ?? finalized.entryId ?? null };
}

async function twirpPost(method, payload, env, options = {}) {
  const { allowConflict = false, allowNotFound = false, retryDelayMs = DEFAULT_RETRY_DELAY_MS } = options;
  const baseUrl = env.ACTIONS_RESULTS_URL.replace(/\/+$/, '');
  const endpoint = `${baseUrl}${TWIRP_SERVICE_PATH}/${method}`;
  const safeEndpoint = stripUrlQuery(endpoint);
  let lastError;
  for (let attempt = 1; attempt <= DEFAULT_MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.ACTIONS_RUNTIME_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      const text = await response.text();
      if (allowConflict && (response.status === 409 || saysAlreadyExists(text))) {
        return { conflict: true, ok: false };
      }
      if (allowNotFound && response.status === 404 && text.includes('not_found')) {
        return { ok: false };
      }
      if (isRetryableHttpStatus(response.status)) {
        lastError = new Error(`${method} (${safeEndpoint}) failed with HTTP ${response.status}`);
        if (attempt < DEFAULT_MAX_ATTEMPTS) {
          await delayMs(computeRetryDelayMs(response.status, response.headers.get('retry-after'), attempt, retryDelayMs));
          continue;
        }
        throw lastError;
      }
      if (!response.ok) {
        throw new Error(`${method} failed with HTTP ${response.status}: ${stripUrlQuery(text.slice(0, 256))}`);
      }
      return JSON.parse(text);
    } catch (error) {
      lastError = error;
      const isNetworkError = error instanceof TypeError;
      if (!isNetworkError || attempt === DEFAULT_MAX_ATTEMPTS) {
        throw error;
      }
      await delayMs(computeRetryDelayMs(0, null, attempt, retryDelayMs));
    }
  }
  throw lastError;
}

async function uploadFileToSignedUrl({
  uploadUrl,
  filePath,
  sizeBytes,
  singleRequestLimitBytes,
  blockSizeBytes,
  retryDelayMs,
}) {
  if (sizeBytes <= singleRequestLimitBytes) {
    await uploadSingleBlob(uploadUrl, filePath, sizeBytes, retryDelayMs);
    return;
  }
  await uploadBlobInBlocks(uploadUrl, filePath, sizeBytes, blockSizeBytes, retryDelayMs);
}

function uploadSingleBlob(uploadUrl, filePath, sizeBytes, retryDelayMs) {
  return sendSignedPut({
    url: uploadUrl,
    headers: {
      'Content-Length': String(sizeBytes),
      'x-ms-blob-type': 'BlockBlob',
    },
    createBody: () => (sizeBytes === 0 ? Buffer.alloc(0) : createReadStream(filePath)),
    retryDelayMs,
    operation: 'Signed blob upload',
  });
}

async function uploadBlobInBlocks(uploadUrl, filePath, sizeBytes, blockSizeBytes, retryDelayMs) {
  const separator = uploadUrl.includes('?') ? '&' : '?';
  const blockIds = [];
  for (let start = 0, index = 0; start < sizeBytes; start += blockSizeBytes, index += 1) {
    const end = Math.min(start + blockSizeBytes, sizeBytes);
    const blockId = encodeBlockId(index);
    await sendSignedPut({
      url: `${uploadUrl}${separator}comp=block&blockid=${blockId}`,
      headers: { 'Content-Length': String(end - start) },
      createBody: () => createReadStream(filePath, { start, end: end - 1 }),
      retryDelayMs,
      operation: 'Signed block upload',
    });
    blockIds.push(blockId);
  }
  const blockListEntries = blockIds.map((blockId) => `<Latest>${blockId}</Latest>`).join('');
  const blockListXml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${blockListEntries}</BlockList>`;
  const blockListBytes = Buffer.from(blockListXml, 'utf8');
  await sendSignedPut({
    url: `${uploadUrl}${separator}comp=blocklist`,
    headers: {
      'Content-Type': 'application/xml',
      'Content-Length': String(blockListBytes.length),
    },
    createBody: () => blockListBytes,
    retryDelayMs,
    operation: 'Signed block list commit',
  });
}

// Azure requires equal-length base64 block IDs; 9 ASCII digits encode to 12 URL-safe chars without padding.
function encodeBlockId(index) {
  return Buffer.from(String(100_000_000 + index), 'utf8').toString('base64');
}

async function sendSignedPut({ url, headers, createBody, retryDelayMs, operation }) {
  let lastError;
  for (let attempt = 1; attempt <= DEFAULT_MAX_ATTEMPTS; attempt += 1) {
    try {
      const outcome = await executeSignedPut({ url, headers, createBody, operation });
      if (!outcome.retryable) {
        return;
      }
      lastError = outcome.error;
      if (attempt < DEFAULT_MAX_ATTEMPTS) {
        await delayMs(computeRetryDelayMs(outcome.status, outcome.retryAfter, attempt, retryDelayMs));
      }
    } catch (error) {
      lastError = error;
      if (error.nonRetryable || attempt === DEFAULT_MAX_ATTEMPTS) {
        throw error;
      }
      await delayMs(computeRetryDelayMs(0, null, attempt, retryDelayMs));
    }
  }
  throw lastError;
}

function executeSignedPut({ url, headers, createBody, operation }) {
  const target = new URL(url);
  const safeUrl = stripUrlQuery(url);
  const sender = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolvePromise, rejectPromise) => {
    const req = sender(target, { method: 'PUT', headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status >= 200 && status < 300) {
          resolvePromise({ retryable: false });
          return;
        }
        const body = stripUrlQuery(Buffer.concat(chunks).toString('utf8').slice(0, 256));
        const error = new Error(`${operation} (${safeUrl}) failed with HTTP ${status}: ${body}`);
        if (isRetryableHttpStatus(status)) {
          resolvePromise({
            retryable: true,
            status,
            retryAfter: res.headers['retry-after'] ?? null,
            error,
          });
          return;
        }
        error.nonRetryable = true;
        rejectPromise(error);
      });
    });
    req.on('error', (error) => {
      rejectPromise(new Error(`${operation} (${safeUrl}) failed: ${stripUrlQuery(error.message)}`));
    });
    const body = createBody();
    if (Buffer.isBuffer(body)) {
      req.end(body);
      return;
    }
    body.on('error', (error) => req.destroy(error));
    body.pipe(req);
  });
}

function isRetryableHttpStatus(status) {
  return status === 429 || status >= 500;
}

function computeRetryDelayMs(status, retryAfterHeader, attempt, baseDelayMs) {
  if (baseDelayMs <= 0) {
    return 0;
  }
  if (retryAfterHeader) {
    const seconds = Number.parseInt(String(retryAfterHeader), 10);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds, MAX_RETRY_AFTER_SECONDS) * 1000;
    }
  }
  const initialDelay = status === 429 ? Math.max(baseDelayMs, RATE_LIMIT_RETRY_DELAY_MS) : baseDelayMs;
  return initialDelay * 4 ** (attempt - 1);
}

function saysAlreadyExists(text) {
  const lower = text.toLowerCase();
  return lower.includes('already_exists') || lower.includes('already exists');
}
