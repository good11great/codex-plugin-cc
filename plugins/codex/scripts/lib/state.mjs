import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveWorkspaceRoot } from "./workspace.mjs";

const STATE_VERSION = 1;
const PLUGIN_DATA_ENV = "CLAUDE_PLUGIN_DATA";
const FALLBACK_STATE_ROOT_DIR = path.join(os.tmpdir(), "codex-companion");
const STATE_FILE_NAME = "state.json";
const JOBS_DIR_NAME = "jobs";
const MAX_JOBS = 50;
const LOCK_RETRY_MS = 10;
const LOCK_STALE_MS = 30000;
// Longer than LOCK_STALE_MS, so an abandoned lock is reclaimed before anyone gives up.
const LOCK_TIMEOUT_MS = 35000;
const FILE_RETRY_ATTEMPTS = 50;
// Windows reports these while another process briefly holds or replaces a file.
const TRANSIENT_FILE_ERRORS = new Set(["EACCES", "EBUSY", "EPERM"]);

function nowIso() {
  return new Date().toISOString();
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function retryTransientFileErrors(operation) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return operation();
    } catch (error) {
      if (process.platform !== "win32" || !TRANSIENT_FILE_ERRORS.has(error?.code) || attempt >= FILE_RETRY_ATTEMPTS) {
        throw error;
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

function isLockAbandoned(lockFile) {
  try {
    if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) {
      return true;
    }
    const ownerPid = Number(fs.readFileSync(lockFile, "utf8"));
    if (!Number.isInteger(ownerPid) || ownerPid <= 0) {
      return false;
    }
    process.kill(ownerPid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

function tryCreateLock(lockFile) {
  try {
    fs.writeFileSync(lockFile, String(process.pid), { encoding: "utf8", flag: "wx" });
    return true;
  } catch (error) {
    if (error?.code === "EEXIST" || (process.platform === "win32" && TRANSIENT_FILE_ERRORS.has(error?.code))) {
      return false;
    }
    throw error;
  }
}

function releaseLock(lockFile) {
  retryTransientFileErrors(() => {
    // Another process may own the lock by now if this one was suspended past LOCK_STALE_MS.
    if (fs.existsSync(lockFile) && fs.readFileSync(lockFile, "utf8") === String(process.pid)) {
      fs.rmSync(lockFile, { force: true });
    }
  });
}

function reclaimAbandonedLock(lockFile) {
  if (!isLockAbandoned(lockFile)) {
    return;
  }
  // Only one process may reclaim at a time, or a second one could delete the lock the first just took.
  const reclaimFile = `${lockFile}.reclaim`;
  if (!tryCreateLock(reclaimFile)) {
    if (isLockAbandoned(reclaimFile)) {
      retryTransientFileErrors(() => fs.rmSync(reclaimFile, { force: true }));
    }
    return;
  }
  try {
    if (isLockAbandoned(lockFile)) {
      retryTransientFileErrors(() => fs.rmSync(lockFile, { force: true }));
    }
  } finally {
    releaseLock(reclaimFile);
  }
}

function withStateLock(cwd, fn) {
  ensureStateDir(cwd);
  const lockFile = `${resolveStateFile(cwd)}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;

  while (!tryCreateLock(lockFile)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for the Codex job state lock: ${lockFile}`);
    }
    reclaimAbandonedLock(lockFile);
    sleepSync(LOCK_RETRY_MS);
  }

  try {
    return fn();
  } finally {
    releaseLock(lockFile);
  }
}

function writeFileAtomic(filePath, contents) {
  const tempFile = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempFile, contents, "utf8");
  try {
    retryTransientFileErrors(() => fs.renameSync(tempFile, filePath));
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    throw error;
  }
}

function defaultState() {
  return {
    version: STATE_VERSION,
    config: {
      stopReviewGate: false
    },
    jobs: []
  };
}

// Finding the workspace root starts git, which is slow on Windows and must not happen under the lock.
const stateDirCache = new Map();

export function resolveStateDir(cwd) {
  const cacheKey = JSON.stringify([cwd, process.env[PLUGIN_DATA_ENV] ?? null]);
  let stateDir = stateDirCache.get(cacheKey);
  if (!stateDir) {
    stateDir = computeStateDir(cwd);
    stateDirCache.set(cacheKey, stateDir);
  }
  return stateDir;
}

function computeStateDir(cwd) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  let canonicalWorkspaceRoot = workspaceRoot;
  try {
    canonicalWorkspaceRoot = fs.realpathSync.native(workspaceRoot);
  } catch {
    canonicalWorkspaceRoot = workspaceRoot;
  }

  const slugSource = path.basename(workspaceRoot) || "workspace";
  const slug = slugSource.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const hash = createHash("sha256").update(canonicalWorkspaceRoot).digest("hex").slice(0, 16);
  const pluginDataDir = process.env[PLUGIN_DATA_ENV];
  const stateRoot = pluginDataDir ? path.join(pluginDataDir, "state") : FALLBACK_STATE_ROOT_DIR;
  return path.join(stateRoot, `${slug}-${hash}`);
}

export function resolveStateFile(cwd) {
  return path.join(resolveStateDir(cwd), STATE_FILE_NAME);
}

export function resolveJobsDir(cwd) {
  return path.join(resolveStateDir(cwd), JOBS_DIR_NAME);
}

export function ensureStateDir(cwd) {
  fs.mkdirSync(resolveJobsDir(cwd), { recursive: true });
}

export function loadState(cwd) {
  const stateFile = resolveStateFile(cwd);
  if (!fs.existsSync(stateFile)) {
    return defaultState();
  }

  // A read failure must not look like an empty state, or the next save would drop every job.
  const contents = retryTransientFileErrors(() => fs.readFileSync(stateFile, "utf8"));
  try {
    const parsed = JSON.parse(contents);
    return {
      ...defaultState(),
      ...parsed,
      config: {
        ...defaultState().config,
        ...(parsed.config ?? {})
      },
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : []
    };
  } catch {
    return defaultState();
  }
}

function pruneJobs(jobs) {
  return [...jobs]
    .sort((left, right) => String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? "")))
    .slice(0, MAX_JOBS);
}

function removeFileIfExists(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
}

export function saveState(cwd, state) {
  const previousJobs = loadState(cwd).jobs;
  ensureStateDir(cwd);
  const nextJobs = pruneJobs(state.jobs ?? []);
  const nextState = {
    version: STATE_VERSION,
    config: {
      ...defaultState().config,
      ...(state.config ?? {})
    },
    jobs: nextJobs
  };

  const retainedIds = new Set(nextJobs.map((job) => job.id));
  for (const job of previousJobs) {
    if (retainedIds.has(job.id)) {
      continue;
    }
    removeJobFile(resolveJobFile(cwd, job.id));
    removeFileIfExists(job.logFile);
  }

  writeFileAtomic(resolveStateFile(cwd), `${JSON.stringify(nextState, null, 2)}\n`);
  return nextState;
}

export function updateState(cwd, mutate) {
  return withStateLock(cwd, () => {
    const state = loadState(cwd);
    mutate(state);
    return saveState(cwd, state);
  });
}

export function generateJobId(prefix = "job") {
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${random}`;
}

export function upsertJob(cwd, jobPatch) {
  return updateState(cwd, (state) => {
    const timestamp = nowIso();
    const existingIndex = state.jobs.findIndex((job) => job.id === jobPatch.id);
    if (existingIndex === -1) {
      state.jobs.unshift({
        createdAt: timestamp,
        updatedAt: timestamp,
        ...jobPatch
      });
      return;
    }
    state.jobs[existingIndex] = {
      ...state.jobs[existingIndex],
      ...jobPatch,
      updatedAt: timestamp
    };
  });
}

export function listJobs(cwd) {
  return loadState(cwd).jobs;
}

export function setConfig(cwd, key, value) {
  return updateState(cwd, (state) => {
    state.config = {
      ...state.config,
      [key]: value
    };
  });
}

export function getConfig(cwd) {
  return loadState(cwd).config;
}

export function writeJobFile(cwd, jobId, payload) {
  ensureStateDir(cwd);
  const jobFile = resolveJobFile(cwd, jobId);
  writeFileAtomic(jobFile, `${JSON.stringify(payload, null, 2)}\n`);
  return jobFile;
}

export function readJobFile(jobFile) {
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

function removeJobFile(jobFile) {
  if (fs.existsSync(jobFile)) {
    fs.unlinkSync(jobFile);
  }
}

export function resolveJobLogFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.log`);
}

export function resolveJobFile(cwd, jobId) {
  ensureStateDir(cwd);
  return path.join(resolveJobsDir(cwd), `${jobId}.json`);
}
