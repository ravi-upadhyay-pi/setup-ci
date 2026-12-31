import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { hasGhaCacheEnv, saveCacheBlob } from './gha_cache.mjs';
import {
  computeCacheVersion,
  delayMs,
  graphDbPath,
  isGitWorktreeClean,
  isProcessAlive,
  logNotice,
  logWarning,
  removeIfPresent,
  sendSignal,
} from './lib.mjs';

const execFileAsync = promisify(execFile);

/** Saves the Weld graph snapshot and flushes/stops reapi-cache concurrently. */
export async function runPost(env = process.env) {
  const state = readPostState(env);
  await Promise.allSettled([maybeSaveSnapshot(state, env), stopReapiCache(state, env)]);
}

function readPostState(env) {
  return {
    weldBin: env.STATE_WELD_BIN || '',
    workDir: env.STATE_WELD_WORKDIR || '',
    canWrite: env.STATE_WELD_CAN_WRITE === 'true',
    snapshotKey: env.STATE_WELD_SNAPSHOT_KEY || '',
    weldVersion: env.STATE_WELD_VERSION || 'weld-latest',
    ciDir: env.STATE_WELD_CI_DIR || '',
    reapiCacheBin: env.STATE_WELD_REAPI_CACHE_BIN || '',
    reapiCachePid: parsePositiveInt(env.STATE_WELD_REAPI_CACHE_PID),
    reapiCachePort: parsePositiveInt(env.STATE_WELD_REAPI_CACHE_PORT),
  };
}

async function maybeSaveSnapshot(state, env) {
  if (!state.canWrite || !state.weldBin || !state.workDir || !state.snapshotKey) {
    return;
  }
  const jobStatus = env.POST_JOB_STATUS || env.JOB_STATUS || '';
  if (jobStatus !== 'success') {
    const reason = jobStatus
      ? `job status is '${jobStatus}'`
      : "POST_JOB_STATUS is not set (add 'env: POST_JOB_STATUS: ${{ job.status }}' to the action step)";
    logNotice(`Skipping Weld graph snapshot save because ${reason}.`);
    return;
  }
  if (!hasGhaCacheEnv(env)) {
    return;
  }
  if (!isGitWorktreeClean(state.workDir)) {
    logNotice('Skipping Weld graph snapshot save because working tree has uncommitted changes.');
    return;
  }
  if (!existsSync(graphDbPath(state.workDir))) {
    return;
  }
  const ciDir = state.ciDir || join(state.workDir, '.weld-ci');
  mkdirSync(ciDir, { recursive: true });
  const tempPath = join(ciDir, 'save-snapshot.sqlite.gz');
  removeIfPresent(tempPath);
  try {
    const { stdout, stderr } = await execFileAsync(
      state.weldBin,
      ['--repo', state.workDir, 'state', 'save', tempPath],
      { cwd: state.workDir, env },
    );
    if (stdout) {
      process.stdout.write(stdout);
    }
    if (stderr) {
      process.stderr.write(stderr);
    }
    const result = await saveCacheBlob({
      key: state.snapshotKey,
      version: computeCacheVersion(state.weldVersion),
      filePath: tempPath,
      env,
    });
    if (result.saved) {
      logNotice(`Saved Weld graph snapshot under key '${state.snapshotKey}'.`);
      return;
    }
    logNotice(`Skipped Weld graph snapshot upload (${result.reason}).`);
  } catch (error) {
    logWarning(`Failed to save Weld graph snapshot: ${error.message}`);
  } finally {
    removeIfPresent(tempPath);
  }
}

async function stopReapiCache(state, env) {
  if (!state.reapiCachePid || !isProcessAlive(state.reapiCachePid)) {
    return;
  }
  if (state.reapiCacheBin && state.reapiCachePort) {
    try {
      const { stdout, stderr } = await execFileAsync(
        state.reapiCacheBin,
        ['flush', '--port', String(state.reapiCachePort)],
        { env },
      );
      if (stdout) {
        process.stdout.write(stdout);
      }
      if (stderr) {
        process.stderr.write(stderr);
      }
      if (await waitForExit(state.reapiCachePid, 3000)) {
        return;
      }
    } catch (error) {
      logWarning(`reapi-cache flush failed: ${error.message}`);
    }
  }
  sendSignal(state.reapiCachePid, 'SIGTERM');
  if (await waitForExit(state.reapiCachePid, 5000)) {
    return;
  }
  sendSignal(state.reapiCachePid, 'SIGKILL');
  await waitForExit(state.reapiCachePid, 1000);
}

function parsePositiveInt(rawValue) {
  if (!rawValue) {
    return 0;
  }
  const parsed = Number(rawValue);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

async function waitForExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return true;
    }
    await delayMs(50);
  }
  return !isProcessAlive(pid);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runPost().catch((error) => {
    logWarning(`Weld post step failed: ${error.message}`);
  });
}
